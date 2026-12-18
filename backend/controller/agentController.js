const ConversationalAgent = require("../Agents/ConversationalAgent");
const SafetyAgent = require("../Agents/SafetyAgent");
const OrderPlacementAgent = require("../Agents/OrderPlacementAgent");
const PredictiveRefillAgent = require("../Agents/PredictiveRefillAgent");
const PrescriptionAgent = require("../Agents/PrescriptionAgent");
const AgentLog = require('../schema/AgentLog');
const Medicine = require('../schema/Medicine');
const Cart = require('../schema/Cart');
const Prescription = require('../schema/Prescription');
const Order = require('../schema/Order');
const OrderConfirmation = require('../schema/OrderConfirmation');
const User = require('../schema/User');
const Notification = require('../schema/Notification');
const langfuse = require('../utils/langfuseClient');
const fs = require('fs');
const { uploadToCloudinary } = require('../utils/cloudinary');
const ErrorHandler = require('../utils/ErrorHandler');
const asyncHandler = require('../utils/asyncHandler');

// Configuration from environment
const CONFIDENCE_THRESHOLD = parseFloat(process.env.PRESCRIPTION_CONFIDENCE_THRESHOLD || 0.75);
const MAX_PRESCRIPTION_AGE_MONTHS = parseInt(process.env.PRESCRIPTION_MAX_AGE_MONTHS || 6);

exports.chatUpload = asyncHandler(async (req, res, next) => {
    const userId = req.user.id;
    const file = req.file;

    if (!file) {
        return next(new ErrorHandler("No file uploaded", 400));
    }

    console.log(`Chat Upload: File received: ${file.originalname}, Path: ${file.path}`);

    const trace = langfuse ? langfuse.trace({
        name: "Prescription-Upload-Flow",
        userId: userId.toString(),
        metadata: { filename: file.originalname }
    }) : null;

    // Helper for file cleanup
    const cleanup = () => {
        if (file?.path) fs.unlink(file.path, () => { });
    };

    try {
        // Get cart and candidate medicines
        const cart = await Cart.findOne({ userId, status: 'PENDING' }).populate('items.medicineId');
        const pendingOrder = await OrderConfirmation.findOne({
            userId,
            status: { $in: ['WAITING', 'AWAITING_QUANTITY'] },
            expiresAt: { $gt: new Date() }
        }).sort({ createdAt: -1 }).populate('pendingOrderData.items.medicineId');

        let medicinesRequiringPresc = cart ? cart.items.filter(i => i.medicineId && i.medicineId.prescriptionRequired).map(i => i.medicineId) : [];

        if (pendingOrder && pendingOrder.pendingOrderData && pendingOrder.pendingOrderData.items) {
            const orderMeds = pendingOrder.pendingOrderData.items
                .filter(i => i.medicineId && i.medicineId.prescriptionRequired)
                .map(i => i.medicineId);
            medicinesRequiringPresc = [...new Set([...medicinesRequiringPresc, ...orderMeds])];
        }

        // Contextual History Recovery
        if (medicinesRequiringPresc.length === 0) {
            const recentRejections = await AgentLog.find({
                userId,
                workflowStatus: { $in: ['REJECTED_BY_SAFETY', 'PROCESSED', 'COMPLETED_CONVERSATION'] },
                timestamp: { $gt: new Date(Date.now() - 10 * 60 * 1000) }
            }).sort({ timestamp: -1 }).limit(3);

            const allPrescMeds = await Medicine.find({ prescriptionRequired: true });

            outerLoop: for (const log of recentRejections) {
                const combinedText = `${log.userMessage} ${log.agentResponse}`.toLowerCase();
                if (/prescription|upload|doctor|valid|required/i.test(combinedText)) {
                    for (const med of allPrescMeds) {
                        const medName = med.name.toLowerCase();
                        if (combinedText.includes(medName)) {
                            medicinesRequiringPresc.push(med);
                            break outerLoop;
                        }
                    }
                }
            }
        }

        let candidates = medicinesRequiringPresc;

        if (candidates.length === 0) {
            cleanup();
            if (trace) trace.update({ output: "No candidates found" });
            return res.json({
                success: true,
                data: {
                    agentResponse: {
                        answer: "I couldn't identify which medicine you're uploading this prescription for. Please add the medicine to your cart first, or say 'Order [medicine name]' so I know what to check!",
                        intent: 'UPLOAD_PRESCRIPTION'
                    }
                }
            });
        }

        // Perform OCR Analysis
        const analysisSpan = trace ? trace.span({ name: "Perform-OCR-Analysis" }) : null;
        const analysis = await PrescriptionAgent.analyzePrescription(file.path, userId, analysisSpan);
        if (analysisSpan) analysisSpan.end({ output: analysis });

        const decisionSpan = trace ? trace.span({ name: "Medicine-Matching-Decision", input: { detected: analysis.detectedMedicines } }) : null;

        let targetMedicine = null;
        if (analysis.detectedMedicines && analysis.detectedMedicines.length > 0) {
            const match = candidates.find(c =>
                analysis.detectedMedicines.some(det => det.toLowerCase() === c.name.toLowerCase())
            );
            if (match) targetMedicine = match;
        }

        if (!targetMedicine && analysis.detectedMedicines && analysis.detectedMedicines.length > 0) {
            for (const cand of candidates) {
                const candName = cand.name.toLowerCase();
                if (analysis.detectedMedicines.some(det => det.toLowerCase().includes(candName) || candName.includes(det.toLowerCase()))) {
                    targetMedicine = cand;
                    break;
                }
            }
        }

        if (decisionSpan) decisionSpan.end({ output: { matched: targetMedicine?.name || 'none' } });

        if (!targetMedicine && analysis.detectedMedicines && analysis.detectedMedicines.length > 0) {
            const detectedMeds = analysis.detectedMedicines.join(', ');
            cleanup();
            return res.json({
                success: true,
                data: {
                    agentResponse: {
                        answer: `I detected **${detectedMeds}** on this document, but not the **${candidates.map(c => c.name).join(' or ')}** you're trying to order. Please upload the correct prescription.`,
                        intent: 'FALLBACK'
                    }
                }
            });
        }

        if (!targetMedicine) {
            cleanup();
            if (trace) trace.update({ output: "No target medicine matched" });
            return res.json({
                success: true,
                data: {
                    agentResponse: {
                        answer: "I couldn't identify a matching medicine in our system from this prescription. Could you please specify which medicine this is for?",
                        intent: 'FALLBACK'
                    }
                }
            });
        }

        if (!targetMedicine.prescriptionRequired) {
            cleanup();
            const responseText = `Actually, ${targetMedicine.name} doesn't require a prescription! You can buy it directly.`;
            if (trace) trace.update({ output: responseText, metadata: { status: 'OTC_REDIRECT' } });
            return res.json({
                success: true,
                data: {
                    agentResponse: {
                        answer: responseText,
                        intent: 'ADD_TO_CART',
                        items: [{ medicine_name: targetMedicine.name, quantity: 1 }]
                    }
                }
            });
        }

        if (targetMedicine.stock <= 0) {
            cleanup();
            const responseText = `I've found ${targetMedicine.name} on the prescription, but it's currently out of stock.`;
            if (trace) trace.update({ output: responseText, metadata: { status: 'OUT_OF_STOCK' } });
            return res.json({
                success: true,
                data: {
                    agentResponse: {
                        answer: responseText,
                        intent: 'FALLBACK'
                    }
                }
            });
        }

        const medicineValidation = await PrescriptionAgent.validateMedicineInPrescription(
            targetMedicine._id,
            analysis.detectedMedicines
        );

        // CLOUDINARY UPLOAD
        let finalImageUrl = `/uploads/${file.filename}`;
        let cloudinaryPublicId = null;
        try {
            const cloudResult = await uploadToCloudinary(file.path);
            if (cloudResult) {
                finalImageUrl = cloudResult.url;
                cloudinaryPublicId = cloudResult.publicId;
            }
        } catch (cloudErr) {
            console.error("Cloudinary Upload (Agent) Failed:", cloudErr);
        }

        const presc = new Prescription({
            userId,
            medicineId: targetMedicine._id,
            status: medicineValidation.isValid ? analysis.status : 'REJECTED',
            imageUrl: finalImageUrl,
            cloudinaryPublicId,
            issuedBy: analysis.doctorName || "Extracted by OCR",
            validTill: (analysis.issuedDate && !isNaN(new Date(analysis.issuedDate).getTime()))
                ? new Date(new Date(analysis.issuedDate).getTime() + 180 * 24 * 60 * 60 * 1000)
                : new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
            isReusable: targetMedicine.isChronic,
            extractedData: {
                confidence: analysis.confidence,
                detectedMedicines: analysis.detectedMedicines,
                doctorName: analysis.doctorName,
                issuedDate: analysis.issuedDate,
                dosage: analysis.dosage,
                validationNotes: analysis.validationNotes,
                structuredData: analysis.structuredData
            }
        });

        await presc.save();

        const confScore = (analysis.confidence / 100).toFixed(2);
        let responseText = `I've processed the document. Status: ${analysis.status} (Score: ${confScore})`;

        if (!medicineValidation.isValid) {
            responseText = `❌ **Status: REJECTED** (Score: ${confScore})\nReason: I couldn't find any mention of **${targetMedicine.name}** on this document. Please upload the correct prescription.`;
        } else if (analysis.status === 'REJECTED') {
            responseText = `❌ **Status: REJECTED** (Score: ${confScore})\nReason: ${analysis.validationNotes}`;
        } else if (analysis.status === 'PENDING_ADMIN_REVIEW') {
            responseText = `⚠ **Status: PHARMACIST REVIEW REQUIRED** (Score: ${confScore})\nReason: ${analysis.validationNotes}\n\nA human pharmacist will verify this shortly.`;
        } else if (analysis.status === 'VERIFIED') {
            responseText = `✅ **Status: ACCEPTED** (Score: ${confScore})\nI've verified your prescription for **${targetMedicine.name}**. You can proceed to checkout!`;
        } else if (analysis.status === 'DANGEROUS') {
            responseText = `🛑 **Status: REJECTED (HIGH RISK)**\nReason: My safety engine detected dangerous interactions or dosages. Manual review is mandatory.`;
        }

        if (global.io) {
            global.io.to(String(userId)).emit('prescription_updated', presc);
            global.io.to(String(userId)).emit('notification', {
                type: 'prescription',
                message: responseText
            });
        }

        await new AgentLog({
            userId,
            agentName: 'ConversationalAgent',
            userMessage: `[File Upload: ${file.originalname}]`,
            agentResponse: responseText,
            intent: 'UPLOAD_PRESCRIPTION',
            workflowStatus: analysis.status || 'PENDING'
        }).save();

        if (trace) trace.update({ output: responseText });

        res.json({
            success: true,
            data: {
                agentResponse: {
                    answer: responseText,
                    intent: 'UPLOAD_PRESCRIPTION',
                    thought_process: "User uploaded a file. Performed clinical analysis using PrescriptionAgent."
                },
                prescription: presc
            }
        });

    } catch (error) {
        cleanup();
        if (trace) trace.update({ output: error.message, level: "ERROR" });
        return next(error);
    }
});

exports.chat = asyncHandler(async (req, res, next) => {
    const { userMessage: originalMessage, userHistory: chatHistory, sessionId, language = 'English' } = req.body;
    const userId = req.user.id;

    if (!originalMessage) {
        return next(new ErrorHandler("userMessage is required", 400));
    }

    let trace = null;
    const user = await User.findById(userId);
    if (!user) return next(new ErrorHandler("User not found", 404));

    // Default language from user profile if not provided in request
    const userLang = language || user.language || 'English';
    const userMessage = originalMessage;

    const informationalIntents = ['VIEW_CART', 'GENERAL_QUERY', 'SYMPTOM_QUERY', 'HISTORY_QUERY', 'FALLBACK'];

    const orderHistory = await Order.find({ userId })
        .sort({ orderDate: -1 })
        .limit(5)
        .populate('items.medicineId', 'name');

    const userCart = await Cart.findOne({ userId, status: 'PENDING' })
        .populate('items.medicineId', 'name');


    try {
        // --- LANGFUSE TRACE START ---
        trace = langfuse ? langfuse.trace({
            name: "Agent-Decision-Flow",
            userId: userId.toString(),
            sessionId: sessionId || "untracked-session",
            metadata: { userMessage, userName: user?.name }
        }) : null;

        const availableMedicines = await Medicine.find().select('name stock price prescriptionRequired dosage unitType alternateNames');
        const userPrescriptions = await Prescription.find({
            userId,
            validTill: { $gt: new Date() }
        }).populate('medicineId', 'name');
        const pendingOrderConfirmation = await OrderConfirmation.findOne({
            userId,
            status: { $in: ['WAITING', 'AWAITING_QUANTITY'] },
            expiresAt: { $gt: new Date() }
        }).sort({ createdAt: -1 });

        const userAddress = user.address1 ? {
            address1: user.address1,
            address2: user.address2,
            city: user.city,
            state: user.state,
            pin: user.pin
        } : null;

        // --- STEP 1: Conversational Agent AI (Decision Generation) ---
        let agentResult = await ConversationalAgent.processMessage(
            userMessage,
            chatHistory || [],
            orderHistory || [],
            availableMedicines,
            userPrescriptions,
            userCart || { items: [] },
            user?.name || "User",
            userAddress,
            trace,
            sessionId,
            userLang,
            pendingOrderConfirmation
        );

        const initialActionableIntents = ['ORDER_MEDICINE', 'ADD_TO_CART'];
        if (initialActionableIntents.includes(agentResult.intent)) {
            const requestedItems = agentResult.items || [];
            if (requestedItems.length === 0) {
                agentResult = {
                    ...agentResult,
                    intent: 'FALLBACK',
                    answer: "I couldn't identify which medicine you want. Please name one medicine and its quantity.",
                    items: []
                };
            } else if (requestedItems.length > 1) {
                const normalizedItems = requestedItems.map(requestedItem => {
                    const requestedName = String(requestedItem.medicine_name || '').toLowerCase();
                    const medicine = availableMedicines.find(item =>
                        item.name.toLowerCase() === requestedName ||
                        (item.alternateNames || []).some(alias => alias.toLowerCase() === requestedName)
                    );
                    const quantity = medicine
                        ? ConversationalAgent._extractRequestedQuantity(userMessage, medicine)
                        : null;
                    return medicine && Number.isSafeInteger(quantity) && quantity > 0
                        ? { ...requestedItem, medicine_name: medicine.name, quantity }
                        : null;
                });
                if (normalizedItems.some(item => item === null)) {
                    agentResult = {
                        ...agentResult,
                        intent: 'FALLBACK',
                        answer: 'Please request one medicine at a time and include its quantity so I can check each order safely.',
                        items: []
                    };
                } else {
                    agentResult.items = normalizedItems;
                }
            } else {
                const requestedItem = requestedItems[0];
                const requestedName = String(requestedItem.medicine_name || '').toLowerCase();
                const medicine = availableMedicines.find(item =>
                    item.name.toLowerCase() === requestedName ||
                    (item.alternateNames || []).some(alias => alias.toLowerCase() === requestedName)
                );
                const pendingItem = pendingOrderConfirmation?.status === 'AWAITING_QUANTITY'
                    ? pendingOrderConfirmation.pendingOrderData.items?.[0]
                    : null;
                const pendingName = String(pendingItem?.medicine_name || '').toLowerCase();
                const isPendingMedicine = pendingItem && (
                    pendingName === requestedName ||
                    pendingItem.medicineId?.toString() === medicine?._id.toString()
                );
                const followUpQuantity = isPendingMedicine
                    ? ConversationalAgent._parseQuantityReply(userMessage)
                    : null;
                const requestedQuantity = followUpQuantity === null
                    ? medicine && ConversationalAgent._extractRequestedQuantity(userMessage, medicine)
                    : followUpQuantity;

                if (!medicine) {
                    agentResult = {
                        ...agentResult,
                        intent: 'FALLBACK',
                        answer: "I couldn't match that medicine to our current inventory. Please check the name or contact a pharmacist.",
                        items: []
                    };
                } else if (!Number.isSafeInteger(requestedQuantity) || requestedQuantity < 1) {
                    agentResult = {
                        ...agentResult,
                        intent: 'QUANTITY_QUERY',
                        resumeIntent: agentResult.intent,
                        answer: `How many ${medicine.unitType || 'units'} of ${medicine.name} would you like? Please reply with a whole number greater than zero.`,
                        items: [{ medicine_name: medicine.name, quantity: null }]
                    };
                } else {
                    agentResult.items = [{ ...requestedItem, medicine_name: medicine.name, quantity: requestedQuantity }];
                }
            }
        }

        // --- STEP 2: Logic Handler based on Intent Decision ---
        const logicSpan = trace ? trace.span({
            name: "Intent-Execution-Decision",
            input: { intent: agentResult.intent, result: agentResult }
        }) : null;

        // Create persistent log of the conversation BEFORE potential early return
        try {
            await new AgentLog({
                userId,
                userMessage: originalMessage,
                agentResponse: agentResult.answer,
                intent: agentResult.intent,
                confidence: agentResult.confidence || 0,
                workflowStatus: agentResult.intent === 'QUANTITY_QUERY'
                    ? 'AWAITING_QUANTITY'
                    : informationalIntents.includes(agentResult.intent) ? 'COMPLETED_CONVERSATION' : 'PROCESSED'
            }).save();
        } catch (logErr) {
            console.error("Informational Logging Error:", logErr);
        }

        if (agentResult.intent === 'QUANTITY_QUERY') {
            const requestedItem = agentResult.items?.[0];
            const requestedName = String(requestedItem?.medicine_name || '').toLowerCase();
            const medicine = availableMedicines.find(item =>
                item.name.toLowerCase() === requestedName ||
                (item.alternateNames || []).some(alias => alias.toLowerCase() === requestedName)
            );
            if (!medicine) {
                agentResult.intent = 'FALLBACK';
                agentResult.answer = "I couldn't match that medicine to our current inventory. Please check the name or contact a pharmacist.";
                agentResult.items = [];
            } else {
                const resumeIntent = agentResult.resumeIntent === 'ADD_TO_CART' ? 'ADD_TO_CART' : 'ORDER_MEDICINE';
                await OrderConfirmation.updateMany(
                    { userId, status: { $in: ['WAITING', 'AWAITING_QUANTITY'] } },
                    { $set: { status: 'CANCELLED' } }
                );
                await new OrderConfirmation({
                    userId,
                    status: 'AWAITING_QUANTITY',
                    pendingOrderData: {
                        items: [{ medicineId: medicine._id, medicine_name: medicine.name, quantity: null }],
                        totalAmount: 0,
                        resumeIntent
                    }
                }).save();
                if (logicSpan) logicSpan.end({ output: 'AWAITING_QUANTITY' });
                if (langfuse) await langfuse.flushAsync();
                return res.json({
                    success: true,
                    data: {
                        agentResponse: agentResult,
                        workflowStatus: 'AWAITING_QUANTITY'
                    }
                });
            }
        }

        if (agentResult.intent === 'CANCEL_QUANTITY') {
            await OrderConfirmation.updateMany(
                { userId, status: 'AWAITING_QUANTITY' },
                { $set: { status: 'CANCELLED' } }
            );
            if (logicSpan) logicSpan.end({ output: 'QUANTITY_REQUEST_CANCELLED' });
            return res.json({
                success: true,
                data: {
                    agentResponse: agentResult,
                    workflowStatus: 'CANCELLED'
                }
            });
        }

        // A. INFORMATIONAL (No DB side-effects)
        if (informationalIntents.includes(agentResult.intent)) {
            if (logicSpan) logicSpan.end({ output: "INFORMATIONAL_QUERY_COMPLETED" });
            if (langfuse) await langfuse.flushAsync();
            return res.json({
                success: true,
                data: {
                    agentResponse: agentResult,
                    workflowStatus: 'COMPLETED_CONVERSATION'
                }
            });
        }

        // B. FINALIZING ORDER (CONFIRM_ORDER or ORDER_PAYMENT)
        if (agentResult.intent === 'CONFIRM_ORDER' || agentResult.intent === 'ORDER_PAYMENT') {
            let pendingConf = await OrderConfirmation.findOne({ userId, status: 'WAITING' }).sort({ createdAt: -1 });

            let finalItems = [];
            let finalTotal = 0;

            if (!pendingConf) {
                // FALLBACK: Build order from AI items if no confirmation exists (e.g., just provided dosage)
                if (agentResult.items && agentResult.items.length > 0) {
                    for (const item of agentResult.items) {
                        const medicine = await Medicine.findOne({ name: new RegExp(item.medicine_name, 'i') });
                        if (medicine) {
                            finalItems.push({
                                medicineId: medicine._id,
                                quantity: item.quantity || 1,
                                dosage: medicine.prescriptionRequired
                                    ? 'As prescribed'
                                    : 'As directed by product label'
                            });
                            finalTotal += (medicine.price * (item.quantity || 1));
                        }
                    }
                } else {
                    if (logicSpan) logicSpan.end({ output: "NO_PENDING_ORDER_FOUND" });
                    if (langfuse) await langfuse.flushAsync();
                    return res.json({
                        success: true,
                        data: {
                            agentResponse: agentResult,
                            workflowStatus: 'NO_PENDING_ORDER'
                        }
                    });
                }
            } else {
                finalItems = pendingConf.pendingOrderData.items;
                finalTotal = pendingConf.pendingOrderData.totalAmount;
            }

            const processedItems = finalItems.map(item => {
                const itemMedicineId = item.medicineId?._id || item.medicineId;
                const medicine = availableMedicines.find(candidate =>
                    candidate._id.toString() === itemMedicineId.toString()
                );
                return {
                    ...item,
                    medicineId: itemMedicineId,
                    medicine_name: item.medicine_name || medicine?.name || '',
                    dosage: medicine?.prescriptionRequired
                        ? 'As prescribed'
                        : 'As directed by product label'
                };
            });

            // NEW: Final Safety Validation before placement
            const safetyItems = processedItems.map(i => ({ medicine_name: i.medicine_name, quantity: i.quantity }));
            const safetyResult = await SafetyAgent.validateOrder(userId, safetyItems, trace, sessionId);
            if (!safetyResult.isApproved) {
                agentResult.answer = `I can't finalize this order yet. ${safetyResult.reasons.join(' ')}`;
                return res.json({
                    success: true,
                    data: {
                        agentResponse: agentResult,
                        workflowStatus: 'REJECTED_BY_SAFETY'
                    }
                });
            }

            const result = await OrderPlacementAgent.processOrder(
                userId,
                processedItems,
                finalTotal,
                trace,
                sessionId
            );

            if (!result.success) {
                agentResult.answer = `I ran into an issue while placing your order: ${result.error}`;
                return res.json({
                    success: true,
                    data: {
                        agentResponse: agentResult,
                        workflowStatus: 'PLACEMENT_FAILED'
                    }
                });
            }

            if (pendingConf) {
                pendingConf.status = 'CONFIRMED';
                await pendingConf.save();
            }

            await Cart.findOneAndUpdate({ userId, status: 'PENDING' }, { $set: { items: [] } });
            agentResult.answer = 'Your order has been placed successfully. Follow the directions on the product label or your prescription.';

            if (logicSpan) logicSpan.end({ output: "ORDER_PLACED_SUCCESSFULLY" });
            if (langfuse) await langfuse.flushAsync();
            return res.json({
                success: true,
                data: {
                    agentResponse: agentResult,
                    order: result.order,
                    workflowStatus: 'ORDER_PLACED'
                }
            });
        }

        // C. CART REMOVAL
        if (agentResult.intent === 'REMOVE_FROM_CART') {
            const itemsToRemove = agentResult.items || [];
            let cart = await Cart.findOne({ userId, status: 'PENDING' });

            if (cart) {
                if (itemsToRemove.length > 0) {
                    for (const item of itemsToRemove) {
                        const escapedName = item.medicine_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        const medicine = await Medicine.findOne({ name: new RegExp(escapedName, 'i') });
                        if (medicine) cart.items.pull({ medicineId: medicine._id });
                    }
                } else if (cart.items.length > 0) {
                    cart.items.pop(); // Remove last if none specified
                }
                await cart.save();
            }

            if (logicSpan) logicSpan.end({ output: "REMOVE_FROM_CART_COMPLETED" });
            if (langfuse) await langfuse.flushAsync();
            return res.json({
                success: true,
                data: {
                    agentResponse: agentResult,
                    workflowStatus: 'REMOVED_FROM_CART'
                }
            });
        }

        // D. CANCEL ORDER
        if (agentResult.intent === 'CANCEL_ORDER') {
            const recentOrder = await Order.findOne({
                userId,
                status: { $nin: ['CANCELLED', 'DELIVERED', 'REJECTED'] }
            }).sort({ orderDate: -1 });

            if (recentOrder) {
                recentOrder.status = 'CANCELLED';
                await recentOrder.save();
                agentResult.answer += ` (Your order #${recentOrder._id.toString().slice(-6)} has been cancelled successfully.)`;

                // Notify admin about cancellation
                await new Notification({
                    recipientRole: 'ADMIN',
                    type: 'order',
                    message: `Order #${recentOrder._id.toString().slice(-6)} has been CANCELLED by ${user?.name || 'a user'}.`
                }).save();
            }

            if (logicSpan) logicSpan.end({ output: "ORDER_CANCELLED" });
            if (langfuse) await langfuse.flushAsync();
            return res.json({
                success: true,
                data: {
                    agentResponse: agentResult,
                    workflowStatus: 'ORDER_CANCELLED'
                }
            });
        }

        // E. REFILL (Suggestion of previous order)
        if (agentResult.intent === 'REFILL') {
            const lastOrder = orderHistory[0];
            if (!lastOrder) {
                agentResult.answer = "I couldn't find any previous orders to refill. What would you like to order today?";
                if (langfuse) await langfuse.flushAsync();
                return res.json({
                    success: true,
                    data: {
                        agentResponse: agentResult,
                        workflowStatus: 'NO_HISTORY'
                    }
                });
            }

            // Map last order to confirmation
            const refillItems = lastOrder.items.map(item => ({
                medicineId: item.medicineId._id,
                medicine_name: item.medicineId.name, // Added for safety check
                quantity: item.quantity,
                dosage: item.dosagePerDay
            }));

            // Validate refill safety (Stock & Prescription)
            const safetyResult = await SafetyAgent.validateOrder(userId, refillItems, trace, sessionId);
            if (!safetyResult.isApproved) {
                agentResult.answer = `I'd love to refill that for you, but I encountered a safety issue: ${safetyResult.reasons.join(' ')}`;
                return res.json({
                    success: true,
                    data: {
                        agentResponse: agentResult,
                        workflowStatus: 'REJECTED_BY_SAFETY'
                    }
                });
            }

            await OrderConfirmation.deleteMany({ userId, status: 'WAITING' });
            await new OrderConfirmation({
                userId,
                pendingOrderData: { items: refillItems, totalAmount: lastOrder.totalAmount }
            }).save();

            agentResult.answer = `I've found your last order with ${lastOrder.items.length} items. Total is ₹${lastOrder.totalAmount}. Should I place this refill for you?`;

            // Create persistent log of the conversation
            await new AgentLog({
                userId,
                userMessage,
                agentResponse: agentResult.answer,
                intent: agentResult.intent,
                confidence: agentResult.confidence || 0,
                workflowStatus: 'AWAITING_CONFIRMATION'
            }).save();

            if (logicSpan) logicSpan.end({ output: "REFILL_AWAITING_CONFIRMATION" });
            if (langfuse) await langfuse.flushAsync();
            return res.json({
                success: true,
                data: {
                    agentResponse: agentResult,
                    workflowStatus: 'AWAITING_CONFIRMATION'
                }
            });
        }

        // F. ACTIONABLE NEW REQUESTS (ORDER_MEDICINE or ADD_TO_CART)
        const actionableIntents = ['ORDER_MEDICINE', 'ADD_TO_CART'];
        if (actionableIntents.includes(agentResult.intent)) {
            console.log("------------------------------------------");
            console.log("DEBUG: Agent Result for Order/Cart Protocol");
            console.log("Intent:", agentResult.intent);
            console.log("Requires Dosage:", agentResult.requiresDosage);
            console.log("------------------------------------------");

            let itemsToValidate = [];
            if (agentResult.items && agentResult.items.length > 0) {
                itemsToValidate = agentResult.items.map(item => ({
                    medicine_name: item.medicine_name,
                    quantity: item.quantity || 1,
                    dosage: item.dosage
                }));
            } else {
                // Fallback: If AI didn't provide items but the intent is ORDER/CART, try to find the medicine in the answer text
                let medName = agentResult.medicine_name;
                if (!medName && agentResult.answer) {
                    const match = agentResult.answer.match(/required for ([\w\s]+)\./i) || agentResult.answer.match(/for ([\w\s]+)\b/i);
                    if (match) medName = match[1].trim();
                }

                if (medName) {
                    itemsToValidate = [{
                        medicine_name: medName,
                        quantity: agentResult.quantity || 1,
                        dosage: agentResult.dosage
                    }];
                }
            }

            // --- SAFETY CHECK FIRST ---
            const safetyResult = itemsToValidate.length > 0
                ? await SafetyAgent.validateOrder(userId, itemsToValidate, trace, sessionId, {
                    requireAddress: false
                })
                : { isApproved: true, details: [], reasons: [] }; // Nothing to validate (might be a generic response)

            if (!safetyResult.isApproved && itemsToValidate.length > 0) {
                await OrderConfirmation.updateMany(
                    { userId, status: 'AWAITING_QUANTITY' },
                    { $set: { status: 'CANCELLED' } }
                );
                const lowStockDetail = safetyResult.details.find(d => d.reason === 'LOW_STOCK');
                if (lowStockDetail) {
                    agentResult.answer = `Currently, ${lowStockDetail.medicine_name} is out of stock. Whenever the medicine is available in stock should I notify you?`;
                    agentResult.intent = 'GENERAL_QUERY';

                    if (trace) trace.update({ output: "OUT_OF_STOCK_PERMISSION_REQUESTED" });
                    return res.json({
                        success: true,
                        data: {
                            agentResponse: agentResult,
                            workflowStatus: 'OUT_OF_STOCK_QUERY'
                        }
                    });
                }

                const safetyMessage = `I'm sorry, I cannot proceed with this request. ${safetyResult.reasons.join(' ')}`;

                // Log this rejection
                await new AgentLog({
                    userId,
                    userMessage: originalMessage,
                    agentResponse: safetyMessage,
                    intent: agentResult.intent,
                    confidence: agentResult.confidence || 0,
                    workflowStatus: 'REJECTED_BY_SAFETY'
                }).save();

                return res.json({
                    success: true,
                    data: {
                        agentResponse: { ...agentResult, answer: safetyMessage },
                        workflowStatus: 'REJECTED_BY_SAFETY'
                    }
                });
            }

            // Execute ADD_TO_CART
            if (agentResult.intent === 'ADD_TO_CART') {
                let cart = await Cart.findOne({ userId, status: 'PENDING' });
                if (!cart) cart = new Cart({ userId, items: [], status: 'PENDING' });

                for (const item of itemsToValidate) {
                    const medicine = await Medicine.findOne({ name: { $regex: new RegExp(`^${item.medicine_name}$`, 'i') } });
                    if (medicine) {
                        const existingItemIdx = cart.items.findIndex(i => i.medicineId.toString() === medicine._id.toString());
                        if (existingItemIdx > -1) cart.items[existingItemIdx].quantity += (item.quantity || 1);
                        else cart.items.push({ medicineId: medicine._id, quantity: item.quantity || 1 });
                    }
                }
                await cart.save();
                await OrderConfirmation.updateMany(
                    { userId, status: 'AWAITING_QUANTITY' },
                    { $set: { status: 'CANCELLED' } }
                );
                if (logicSpan) logicSpan.end({ output: "ADDED_TO_CART" });
                if (langfuse) await langfuse.flushAsync();
                return res.json({
                    success: true,
                    data: {
                        agentResponse: agentResult,
                        workflowStatus: 'ADDED_TO_CART'
                    }
                });
            }

            // ORDER_MEDICINE Confirmation (Staging Phase)
            let calcTotal = 0;
            const confirmedItems = [];

            for (const details of safetyResult.details) {
                const medicine = await Medicine.findById(details.medicineId);
                if (medicine) {
                    const reqItem = itemsToValidate.find(i => i.medicine_name.toLowerCase() === medicine.name.toLowerCase());
                    const qty = reqItem?.quantity || 1;
                    const dosage = medicine.prescriptionRequired
                        ? 'As prescribed'
                        : 'As directed by product label';
                    calcTotal += (medicine.price * qty);
                    confirmedItems.push({
                        medicineId: medicine._id,
                        medicine_name: medicine.name, // Added for easier identification
                        quantity: qty,
                        dosage
                    });
                }
            }

            agentResult.requiresDosage = false;
            agentResult.dosageOptions = [];

            await OrderConfirmation.deleteMany({
                userId,
                status: { $in: ['WAITING', 'AWAITING_QUANTITY'] }
            });
            await new OrderConfirmation({
                userId,
                pendingOrderData: { items: confirmedItems, totalAmount: calcTotal }
            }).save();

            if (logicSpan) logicSpan.end({ output: "AWAITING_CONFIRMATION" });
            if (langfuse) await langfuse.flushAsync();
            return res.json({
                success: true,
                data: {
                    agentResponse: agentResult,
                    workflowStatus: 'AWAITING_CONFIRMATION'
                }
            });
        }

        // G. STOCK NOTIFICATION SUBSCRIPTION
        if (agentResult.intent === 'NOTIFY_STOCK') {
            const medicineName = agentResult.items?.[0]?.medicine_name || agentResult.medicine_name || '';
            console.log(`[NOTIFY_DEBUG] AI requested stock notification for: [${medicineName}]`);

            const userWords = userMessage.toLowerCase();
            const predictedLower = medicineName.toLowerCase();

            const isAffirmative = userWords.match(/\b(yes|yeah|sure|ok|okay|notify|definitely|absolutely)\b/i);

            // Search for medicine in user words or synonyms
            const containsMention = userWords.includes(predictedLower) ||
                (predictedLower === 'ibuprofen' && userWords.includes('advil')) ||
                (predictedLower === 'paracetamol' && userWords.includes('panadol'));

            // If not mentioned and it's an affirmation, check history to ensure the AI isn't hallucinating a random med
            if (!containsMention && isAffirmative) {
                const lastAssistantMsg = (chatHistory || []).reverse().find(m => m.role === 'ai' || m.role === 'agent');
                const lastAssistantContent = lastAssistantMsg?.content?.toLowerCase() || '';

                // If the last assistant message doesn't contain the predicted medicine name or its synonyms, it's a hallucination
                const historyContainsMed = lastAssistantContent.includes(predictedLower) ||
                    (predictedLower === 'ibuprofen' && lastAssistantContent.includes('advil')) ||
                    (predictedLower === 'paracetamol' && lastAssistantContent.includes('panadol'));

                if (!historyContainsMed) {
                    console.warn(`[NOTIFY_SECURITY] Blocked hallucination: AI tried to notify for [${medicineName}] but it wasn't in history or user message.`);
                    agentResult.answer = "I'm sorry, I might have gotten confused. Which medicine would you like me to notify you about?";
                    return res.json({
                        success: true,
                        data: {
                            agentResponse: agentResult,
                            workflowStatus: 'HALLUCINATION_BLOCKED'
                        }
                    });
                }
            } else if (!containsMention && !isAffirmative && userMessage.length > 3) {
                console.warn(`[NOTIFY_SECURITY] Blocked suspected cross-talk: AI tried to notify for [${medicineName}] but user said [${userMessage}]`);
                agentResult.answer = `I'm sorry, I don't have enough information to set up a notification for that brand. Did you mean something else?`;
                return res.json({
                    success: true,
                    data: {
                        agentResponse: agentResult,
                        workflowStatus: 'HALLUCINATION_BLOCKED'
                    }
                });
            }

            const StockAlert = require("../schema/StockAlert");
            const medicine = await Medicine.findOne({ name: new RegExp(medicineName, 'i') });

            if (medicine) {
                // Simplified: Just add/update and confirm
                await StockAlert.findOneAndUpdate(
                    { userId, medicineId: medicine._id, notified: false },
                    { userId, medicineId: medicine._id, notified: false },
                    { upsert: true }
                );
                agentResult.answer = `Ok, I will notify you once ${medicine.name} is in stock!`;
            } else {
                console.warn(`[NOTIFY_ERROR] Medicine [${medicineName}] not found in database.`);
                agentResult.answer = `I couldn't find ${medicineName || 'that medicine'} in our catalog. Would you like me to check for something else?`;
            }

            if (logicSpan) logicSpan.end({ output: "NOTIFY_STOCK_COMPLETED" });
            if (langfuse) await langfuse.flushAsync();
            return res.json({
                success: true,
                data: {
                    agentResponse: agentResult,
                    workflowStatus: 'NOTIFY_STOCK_ADDED'
                }
            });
        }

        if (trace) {
            trace.update({
                output: agentResult.answer,
                metadata: { intent: agentResult.intent, confidence: agentResult.confidence }
            });
        }
        if (langfuse) await langfuse.flushAsync();
        return res.json({
            success: true,
            data: {
                agentResponse: agentResult,
                workflowStatus: 'PROCESSED'
            }
        });
    } catch (error) {
        if (trace) trace.update({ statusMessage: error.message, metadata: { error: true } });
        if (langfuse) await langfuse.flushAsync();
        return next(error);
    }
});

exports.speechToText = asyncHandler(async (req, res, next) => {
    const file = req.file;
    const { language } = req.body;

    if (!file) {
        return next(new ErrorHandler("No audio file uploaded", 400));
    }

    const langMap = {
        'hindi': 'hi-IN',
        'marathi': 'mr-IN',
        'bengali': 'bn-IN',
        'tamil': 'ta-IN',
        'telugu': 'te-IN',
        'kannada': 'kn-IN',
        'gujarati': 'gu-IN',
        'malayalam': 'ml-IN',
        'punjabi': 'pa-IN',
        'odia': 'od-IN',
        'english': 'en-IN'
    };

    const targetLang = language?.toLowerCase() || 'hindi';
    const langCode = langMap[targetLang] || 'unknown';

    const trace = langfuse ? langfuse.trace({
        name: "Speech-To-Text-Service",
        userId: req.user?.id?.toString(),
        metadata: { language: targetLang, langCode }
    }) : null;

    try {
        const sarvamKey = process.env.SPEECH_TO_TEXT_API || process.env.SARVAM_API_KEY;
        if (!sarvamKey) throw new ErrorHandler("Sarvam API key not configured", 500);

        const FormData = require('form-data');
        const axios = require('axios');

        const form = new FormData();
        form.append('language', language);
        form.append('file', fs.createReadStream(file.path), {
            filename: file.originalname || 'audio.webm',
            contentType: file.mimetype
        });
        form.append('model', 'saaras:v3');

        console.log(`[STT_DEBUG] Transcribing audio with Sarvam (saaras:v3): ${file.path}`);

        const response = await axios.post('https://api.sarvam.ai/speech-to-text', form, {
            headers: {
                ...form.getHeaders(),
                'api-subscription-key': sarvamKey
            }
        });

        const transcript = response.data?.transcript || response.data?.text || response.data?.transcription || "";
        console.log(`[STT_DEBUG] Transcript: ${transcript}`);

        if (trace) trace.update({ output: transcript });

        // Cleanup: remove file after transcription
        fs.unlink(file.path, () => { });

        if (langfuse) await langfuse.flushAsync();
        res.json({
            success: true,
            data: { transcript }
        });
    } catch (error) {
        if (file && file.path) fs.unlink(file.path, () => { });
        if (trace) trace.update({ output: error.message, level: "ERROR" });
        return next(error);
    }
});

exports.getLogs = asyncHandler(async (req, res, next) => {
    const logs = await AgentLog.find().sort({ timestamp: -1 });
    res.json({
        success: true,
        data: { logs }
    });
});
