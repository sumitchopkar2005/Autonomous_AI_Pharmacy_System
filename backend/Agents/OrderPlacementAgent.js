const Order = require('../schema/Order');
const Medicine = require('../schema/Medicine');
const InventoryLog = require('../schema/InventoryLog');
const User = require('../schema/User');
const Notification = require('../schema/Notification');
const Prescription = require('../schema/Prescription');
const axios = require('axios');
const { checkLowStockAndNotify } = require('../utils/inventoryUtility');

const langfuse = require('../utils/langfuseClient');

class OrderPlacementAgent {
    constructor() {
        this.langfuse = langfuse;
    }

    async processOrder(userId, items, providedTotalAmount, parentTrace = null, sessionId = null) {
        const trace = parentTrace || (this.langfuse ? this.langfuse.trace({
            name: "order-placement-process",
            userId: userId.toString(),
            sessionId: sessionId || "untracked-session",
            metadata: { itemsCount: items.length }
        }) : null);

        try {
            let totalAmount = 0;
            const itemsWithPrices = [];

            for (const item of items) {
                const medicine = await Medicine.findById(item.medicineId);
                // 1. Stock check
                if (!medicine || medicine.stock < (item.quantity || 1)) {
                    throw new Error(`Insufficient stock for ${medicine?.name || 'requested medicine'}`);
                }

                // --- RESERVE STOCK IMMEDIATELY ---
                medicine.stock -= (item.quantity || 1);
                await medicine.save();

                // Check for low stock and notify admin
                await checkLowStockAndNotify(medicine, global.io);

                // Log Inventory Change
                await new InventoryLog({
                    medicineId: medicine._id,
                    change: -(item.quantity || 1),
                    reason: 'ORDER_PLACED_VIA_AGENT'
                }).save();

                // 2. Prescription check
                if (medicine.prescriptionRequired) {
                    const presc = await Prescription.findOne({
                        userId,
                        medicineId: item.medicineId,
                        status: { $in: ['VERIFIED', 'PENDING_ADMIN_REVIEW'] },
                        validTill: { $gt: new Date() },
                        $or: [
                            { isReusable: true },
                            { isUsed: false }
                        ]
                    });

                    if (!presc) {
                        // REVERT STOCK if prescription fails (though it should have been caught by SafetyAgent)
                        medicine.stock += (item.quantity || 1);
                        await medicine.save();
                        throw new Error(`A verified prescription is required for ${medicine.name}. Please upload one and wait for verification.`);
                    }
                }

                const price = medicine.price || 0;
                const cost = price * (item.quantity || 1);
                totalAmount += cost;

                itemsWithPrices.push({
                    medicineId: item.medicineId,
                    medicineName: medicine.name,
                    quantity: item.quantity || 1,
                    dosagePerDay: item.dosage || "As prescribed",
                    price: price
                });
            }

            const finalTotal = providedTotalAmount || totalAmount;

            // Order data lacks a prescribed supply duration, so use the existing 30-day estimate.
            const estimatedEndDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

            const newOrder = new Order({
                userId,
                items: itemsWithPrices,
                totalAmount: finalTotal,
                status: 'PENDING',
                paymentStatus: 'Pending',
                paymentMethod: 'AI Assistant',
                estimatedEndDate: estimatedEndDate
            });

            const savedOrder = await newOrder.save();

            const user = await User.findById(userId);
            if (process.env.N8N_ORDER_WEBHOOK_URL) {
                axios.post(process.env.N8N_ORDER_WEBHOOK_URL, {
                    orderId: savedOrder._id,
                    userId,
                    phone: user?.phone,
                    status: 'FULFILLMENT_REQUESTED'
                }).catch(err => console.error("n8n Trigger Failed:", err.message));
            }

            // Create notification in DB only if user wants order updates
            const userPref = await User.findById(userId);
            if (userPref && userPref.orderUpdates !== false) {
                const notif = await new Notification({
                    userId,
                    type: 'order',
                    message: `Your order for ${itemsWithPrices.map(i => i.medicineName).join(', ')} has been confirmed! Order ID: ${savedOrder._id}`
                }).save();

                // --- REAL-TIME NOTIFICATION TO USER ---
                if (global.io) {
                    global.io.to(String(userId)).emit('notification', notif);
                }
            }

            // --- REAL-TIME NOTIFICATION TO ADMIN (Always ON) ---
            if (global.io) {
                const adminNotif = await new Notification({
                    recipientRole: 'ADMIN',
                    type: 'order',
                    message: `New AI Order! User ${user?.name || 'Customer'} placed an order via Agent.`
                }).save();

                global.io.to('admin').emit('notification', adminNotif);
                global.io.to('admin').emit('order_created', savedOrder);
            }

            if (trace) await this.langfuse.flushAsync();
            return { success: true, orderId: savedOrder._id, order: savedOrder, message: "Order placed successfully." };
        } catch (error) {
            if (trace) {
                trace.update({ statusMessage: error.message, metadata: { error: true } });
                await this.langfuse.flushAsync();
            }
            console.error("OrderPlacementAgent Error:", error);
            return { success: false, error: error.message };
        }
    }

    async finalizeOrder(orderId, parentTrace = null, sessionId = null) {
        const trace = parentTrace || (this.langfuse ? this.langfuse.trace({
            name: "order-finalization",
            userId: orderId.toString(), // Usually order IDs aren't user IDs but good fallback
            sessionId: sessionId || "untracked-session",
            metadata: { orderId: orderId.toString() }
        }) : null);

        try {
            const order = await Order.findById(orderId).populate('items.medicineId');
            if (!order) throw new Error("Order not found");

            // Keep the existing estimate fallback; item records do not contain supply duration.
            const estimatedEndDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

            // 2. UPDATE ORDER, STOCK & PRESCRIPTION USAGE
            order.estimatedEndDate = estimatedEndDate;
            // order.status = 'PENDING'; // Redundant. Already set in controller
            await order.save();

            for (const item of order.items) {
                // Update Prescription Usage (Acute medicines)
                const med = await Medicine.findById(item.medicineId._id);
                if (med && med.prescriptionRequired) {
                    const presc = await Prescription.findOne({
                        userId: order.userId,
                        medicineId: med._id,
                        status: { $in: ['VERIFIED', 'PENDING_ADMIN_REVIEW'] },
                        validTill: { $gt: new Date() }
                    }).sort({ createdAt: -1 });

                    if (presc) {
                        presc.usedCount += 1;
                        if (!presc.isReusable) {
                            presc.isUsed = true; // Mark as spent if acute
                        }
                        await presc.save();
                    }
                }
            }

            // 3. TRIGGER N8N FULFILLMENT WEBHOOK
            const user = await User.findById(order.userId);
            if (process.env.N8N_ORDER_WEBHOOK_URL) {
                axios.post(process.env.N8N_ORDER_WEBHOOK_URL, {
                    orderId: order._id,
                    userId: order.userId,
                    phone: user.phone,
                    status: 'FULFILLMENT_REQUESTED'
                }).catch(err => console.error("n8n Order Trigger Failed:", err.message));
            }

            // 4. NOTIFICATIONS & POST-ORDER ANALYSIS
            const medicineNames = order.items.map(i => i.medicineId.name).join(', ');

            // Trigger Predictive Refill Analysis immediately to update their health dashboard
            const PredictiveRefillAgent = require('./PredictiveRefillAgent');
            await PredictiveRefillAgent.analyzeAndAlert(order.userId, trace, sessionId);

            // For User (Respect Preference)
            if (user && user.orderUpdates !== false) {
                await new Notification({
                    userId: order.userId,
                    type: 'order',
                    message: `Your order for ${medicineNames} has been confirmed! Predicted end date: ${estimatedEndDate.toDateString()}.`
                }).save();
            }

            // For Admin (Always ON)
            await new Notification({
                recipientRole: 'ADMIN',
                type: 'order',
                message: `New Paid Order! Order #${order._id.toString().slice(-6)} for ${medicineNames} (User: ${user.name}) requires fulfillment.`
            }).save();

            if (trace) await this.langfuse.flushAsync();
            return { success: true };
        } catch (error) {
            if (trace) {
                trace.update({ statusMessage: error.message, metadata: { error: true } });
                await this.langfuse.flushAsync();
            }
            console.error("finalizeOrder Error:", error);
            return { success: false, error: error.message };
        }
    }
}

module.exports = new OrderPlacementAgent();
