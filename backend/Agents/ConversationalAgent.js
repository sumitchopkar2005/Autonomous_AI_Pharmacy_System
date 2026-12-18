const dotenv = require("dotenv");
const { generateAIText } = require('../utils/aiProvider');

dotenv.config()

class ConversationalAgent {
    constructor() {
        // Sarvam AI (Indic Language Translation)
        this.sarvamKey = process.env.SARVAM_API_KEY || process.env.SPEECH_TO_TEXT_API;
        this.sarvamBaseUrl = "https://api.sarvam.ai";
    }

    _stripAndParse(text) {
        if (!text || typeof text !== 'string') return null;
        try {
            const cleaned = text.replace(/```json/g, '').replace(/```/g, '').trim();
            return JSON.parse(cleaned);
        } catch (e) {
            return null;
        }
    }

    _isValidResponse(obj) {
        if (!obj || typeof obj !== 'object') return false;
        if (!obj.intent || typeof obj.answer !== 'string') return false;
        if (typeof obj.confidence !== 'number') return false;
        if (!Array.isArray(obj.items)) obj.items = [];
        return true;
    }

    _normalizeMedicineText(value) {
        return String(value || '')
            .toLowerCase()
            .replace(/(\d)\s+(mg|mcg|g|ml|iu)\b/g, '$1$2')
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
    }

    _findMedicineMatches(query, availableMedicines) {
        const normalizedQuery = this._normalizeMedicineText(query);
        const queryWords = normalizedQuery.split(/\s+/).filter(Boolean);

        return availableMedicines.filter(medicine => {
            const name = this._normalizeMedicineText(medicine.name);
            const names = [name, ...(medicine.alternateNames || []).map(alias => this._normalizeMedicineText(alias))].filter(Boolean);
            if (names.some(candidate => ` ${normalizedQuery} `.includes(` ${candidate} `))) return true;

            const isStrength = word => /^\d+(?:mg|mcg|g|ml|iu|%)$/.test(word);
            const requestedStrengths = queryWords.filter(isStrength);
            const isProductMatch = candidate => {
                const nameWords = candidate.split(/\s+/);
                const medicineStrengths = [
                    ...nameWords.filter(isStrength),
                    ...this._normalizeMedicineText(medicine.dosage).split(/\s+/).filter(isStrength)
                ];
                if (requestedStrengths.some(strength => !medicineStrengths.includes(strength))) return false;

                const strengthIndex = nameWords.findIndex(isStrength);
                const productWords = nameWords
                    .slice(0, strengthIndex === -1 ? nameWords.length : strengthIndex)
                    .filter(word => !['tablet', 'tablets', 'tab', 'capsule', 'capsules', 'cap', 'syrup', 'suspension', 'solution', 'injection', 'cream', 'ointment', 'drops', 'drop', 'gel'].includes(word));

                return productWords.length > 0 && productWords.every(word => queryWords.includes(word));
            };

            return names.some(isProductMatch);
        });
    }

    _extractRequestedQuantity(query, medicine) {
        const normalizedQuery = this._normalizeMedicineText(query);
        const quantityValue = '(\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)';
        const parseValue = value => {
            if (/^\d+$/.test(value)) return Number(value);
            return ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'].indexOf(value) + 1;
        };
        const names = [medicine.name, ...(medicine.alternateNames || [])]
            .map(name => this._normalizeMedicineText(name))
            .filter(Boolean);
        const quantities = [];

        const explicitQuantity = normalizedQuery.match(new RegExp(`\\b(?:quantity|qty)\\s*(?:is\\s*)?${quantityValue}\\b`));
        if (explicitQuantity) quantities.push(parseValue(explicitQuantity[1]));
        const quantityWithUnit = normalizedQuery.match(new RegExp(`\\b${quantityValue}\\s+(?:units?|tablets?|capsules?|packs?)\\b`));
        if (quantityWithUnit) quantities.push(parseValue(quantityWithUnit[1]));

        for (const name of names) {
            const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
            const beforeMedicine = normalizedQuery.match(new RegExp(`\\b${quantityValue}\\s*(?:(?:units?|tablets?|capsules?|packs?)\\s+)?(?:of\\s+)?${escapedName}\\b`));
            const afterMedicine = normalizedQuery.match(new RegExp(`\\b${escapedName}\\s+(?:x\\s*)?${quantityValue}\\b(?!\\s*(?:mg|mcg|g|ml|iu)\\b)`));
            if (beforeMedicine) quantities.push(parseValue(beforeMedicine[1]));
            if (afterMedicine) quantities.push(parseValue(afterMedicine[1]));
        }

        const uniqueQuantities = [...new Set(quantities)];
        return uniqueQuantities.length === 1 ? uniqueQuantities[0] : uniqueQuantities.length === 0 ? null : NaN;
    }

    _parseQuantityReply(message) {
        const normalized = this._normalizeMedicineText(message);
        const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
        const value = `(?:\\d+|${words.join('|')})`;
        const match = normalized.match(new RegExp(`^(${value})(?:\\s+(?:units?|tablets?|capsules?|packs?))?(?:\\s+of\\s+them)?$`));
        if (!match) return null;
        return /^\d+$/.test(match[1]) ? Number(match[1]) : words.indexOf(match[1]) + 1;
    }

    _quantityQuestion(medicine, resumeIntent, answer) {
        return {
            intent: 'QUANTITY_QUERY',
            resumeIntent,
            answer: answer || `How many ${medicine.unitType || 'units'} of ${medicine.name} would you like? Please reply with a whole number.`,
            items: [{ medicine_name: medicine.name, quantity: null }],
            requiresDosage: false,
            dosageOptions: [],
            confidence: 1
        };
    }

    async processMessage(userMessage, chatHistory, orderHistory, availableMedicines, userPrescriptions, userCart, userName, userAddress = null, parentTrace = null, sessionId = null, userLanguage = 'English', pendingOrderConfirmation = null) {
        const langfuse = require('../utils/langfuseClient');
        const span = parentTrace ? parentTrace.span({
            name: "Conversational-Agent-Brain",
            input: { userMessage, userName, userLanguage },
            metadata: { sessionId }
        }) : null;

        if (/^(hi|hello|hey|good morning|good afternoon|good evening)[!. ]*$/i.test(userMessage.trim()) &&
            userLanguage.toLowerCase() === 'english') {
            const greeting = {
                intent: 'GENERAL_QUERY',
                answer: 'Hello! I can help with medicine availability, prescriptions, your cart, or order history. What would you like help with?',
                items: [],
                requiresDosage: false,
                dosageOptions: [],
                confidence: 1
            };
            if (span) span.end({ output: greeting });
            return greeting;
        }

        if (userLanguage.toLowerCase() === 'english') {
            const query = userMessage.trim().toLowerCase();
            const lastAssistantMessage = [...(chatHistory || [])].reverse()
                .find(message => ['ai', 'assistant', 'agent'].includes(message.role));
            const isConfirmingOrder = /^(?:yes|yeah|sure|ok|okay|confirm|place it|do it)[!. ]*$/i.test(query) &&
                /prepare this order for confirmation|place this order|shall i place|confirm.*order/i.test(lastAssistantMessage?.content || '');
            const pendingItems = pendingOrderConfirmation?.pendingOrderData?.items || [];
            const addToCart = /^(?:add|put)\b.*\b(?:cart|basket)\b/i.test(query);
            const placeOrder = /^(?:i want|i need|order|buy|purchase|get me|give me|can i get)\b/i.test(query);

            if (pendingOrderConfirmation?.status === 'AWAITING_QUANTITY' && pendingItems.length === 1) {
                if (/^(?:cancel|never mind|nevermind|stop)[!. ]*$/i.test(query)) {
                    const response = {
                        intent: 'CANCEL_QUANTITY',
                        answer: 'Okay, I cancelled that medicine request.',
                        items: [],
                        requiresDosage: false,
                        dosageOptions: [],
                        confidence: 1
                    };
                    if (span) span.end({ output: response });
                    return response;
                }

                const pendingName = pendingItems[0].medicine_name || pendingItems[0].medicineId?.name || '';
                const medicine = availableMedicines.find(item =>
                    item.name.toLowerCase() === pendingName.toLowerCase() ||
                    item._id?.toString() === pendingItems[0].medicineId?.toString()
                );
                let quantity = this._parseQuantityReply(userMessage);
                if (quantity === null && medicine) {
                    quantity = this._extractRequestedQuantity(userMessage, medicine);
                }

                if (quantity !== null) {
                    if (!Number.isSafeInteger(quantity) || quantity < 1) {
                        const response = this._quantityQuestion(
                            medicine || { name: pendingName, unitType: 'units' },
                            pendingOrderConfirmation.pendingOrderData.resumeIntent || 'ORDER_MEDICINE',
                            'Please enter a whole-number quantity greater than zero.'
                        );
                        if (span) span.end({ output: response });
                        return response;
                    }

                    if (!medicine) {
                        const response = {
                            intent: 'FALLBACK',
                            answer: "I can't find that product in the current inventory. Please start a new request with the medicine name.",
                            items: [],
                            requiresDosage: false,
                            dosageOptions: [],
                            confidence: 1
                        };
                        if (span) span.end({ output: response });
                        return response;
                    }

                    const resumeIntent = pendingOrderConfirmation.pendingOrderData.resumeIntent === 'ADD_TO_CART'
                        ? 'ADD_TO_CART'
                        : 'ORDER_MEDICINE';
                    const response = {
                        intent: resumeIntent,
                        answer: resumeIntent === 'ADD_TO_CART'
                            ? `I'll add ${quantity} ${medicine.name} to your cart.`
                            : `${quantity} ${medicine.name} costs ₹${medicine.price * quantity}. Would you like me to prepare this order for confirmation?`,
                        total_price: medicine.price * quantity,
                        items: [{ medicine_name: medicine.name, quantity }],
                        requiresDosage: false,
                        dosageOptions: [],
                        confidence: 1
                    };
                    if (span) span.end({ output: response });
                    return response;
                }

                if (!addToCart && !placeOrder) {
                    const response = this._quantityQuestion(
                        medicine || { name: pendingName, unitType: 'units' },
                        pendingOrderConfirmation.pendingOrderData.resumeIntent || 'ORDER_MEDICINE'
                    );
                    if (span) span.end({ output: response });
                    return response;
                }
            }

            if (isConfirmingOrder && pendingItems.length > 0) {
                const response = {
                    intent: 'CONFIRM_ORDER',
                    answer: 'Thanks for confirming. I am checking the order requirements now.',
                    items: pendingItems.map(item => ({
                        medicine_name: item.medicine_name || item.medicineId?.name || '',
                        quantity: item.quantity || 1
                    })),
                    requiresDosage: false,
                    dosageOptions: [],
                    confidence: 1
                };
                if (span) span.end({ output: response });
                return response;
            }

            if (addToCart || placeOrder) {
                const matches = this._findMedicineMatches(query, availableMedicines)
                    .sort((left, right) => right.name.length - left.name.length);
                const medicine = matches[0];

                if (!medicine || matches.length > 1) {
                    const response = {
                        intent: 'FALLBACK',
                        answer: medicine
                            ? 'I found more than one matching product. Please specify the strength or exact product name so I select the right one.'
                            : "I couldn't match that medicine to our inventory. Please check the name or contact a pharmacist.",
                        items: [],
                        requiresDosage: false,
                        dosageOptions: [],
                        confidence: 1
                    };
                    if (span) span.end({ output: response });
                    return response;
                }

                const quantity = this._extractRequestedQuantity(query, medicine);
                if (quantity === null) {
                    const response = this._quantityQuestion(medicine, addToCart ? 'ADD_TO_CART' : 'ORDER_MEDICINE');
                    if (span) span.end({ output: response });
                    return response;
                }
                if (!Number.isSafeInteger(quantity) || quantity < 1) {
                    const response = this._quantityQuestion(
                        medicine,
                        addToCart ? 'ADD_TO_CART' : 'ORDER_MEDICINE',
                        'Please provide one whole-number quantity greater than zero.'
                    );
                    if (span) span.end({ output: response });
                    return response;
                }

                const response = {
                    intent: addToCart ? 'ADD_TO_CART' : 'ORDER_MEDICINE',
                    answer: addToCart
                        ? `I've added ${quantity} ${medicine.name} to your cart.`
                        : `${quantity} ${medicine.name} costs ₹${medicine.price * quantity}. Would you like me to prepare this order for confirmation?`,
                    total_price: medicine.price * quantity,
                    items: [{ medicine_name: medicine.name, quantity }],
                    requiresDosage: false,
                    dosageOptions: [],
                    confidence: 1
                };
                if (span) span.end({ output: response });
                return response;
            }
        }

        if (userLanguage.toLowerCase() === 'english' &&
            /\b(available|availability|stock|price|cost|how much|in inventory|do you have|carry|sell)\b/i.test(userMessage)) {
            const matches = this._findMedicineMatches(userMessage, availableMedicines)
                .sort((left, right) => right.name.length - left.name.length);
            const medicine = matches[0];
            const inventoryResponse = medicine
                ? matches.length > 1
                    ? {
                        intent: 'GENERAL_QUERY',
                        answer: `I found several matching products: ${matches.map(item => `${item.name} (stock: ${item.stock}, price: ₹${item.price})`).join('; ')}. Please specify which one you mean.`,
                        items: [],
                        requiresDosage: false,
                        dosageOptions: [],
                        confidence: 1
                    }
                    : {
                    intent: 'GENERAL_QUERY',
                    answer: medicine.stock > 0
                        ? `${medicine.name} is available in our inventory. Current stock: ${medicine.stock}. Price: ₹${medicine.price}. ${medicine.prescriptionRequired ? 'A valid prescription is required.' : 'A prescription is not required.'}`
                        : `${medicine.name} is currently out of stock. Its listed price is ₹${medicine.price}.`,
                    items: [],
                    requiresDosage: false,
                    dosageOptions: [],
                    confidence: 1
                }
                : {
                    intent: 'FALLBACK',
                    answer: "I couldn't match that medicine to an item in our current inventory. Please check the medicine name or contact a pharmacist.",
                    items: [],
                    requiresDosage: false,
                    dosageOptions: [],
                    confidence: 1
                };
            if (span) span.end({ output: inventoryResponse });
            return inventoryResponse;
        }

        const prompt = `
# ROLE
You are Dr. Saahil, an AI pharmacy assistant. Be clear, empathetic, and precise. Do not claim to be a licensed clinician.

# SAFETY AND ACCURACY
- Use only the supplied inventory, cart, prescription, and order data for pharmacy-specific facts. Never invent prices, availability, or user history.
- Do not diagnose, prescribe, or recommend a medicine dose or schedule. For clinical decisions, direct the user to their prescriber or a licensed pharmacist.
- If information is missing or uncertain, say so plainly instead of guessing.

# LANGUAGE PARITY
The user's preferred language is ${userLanguage}.
- You MUST respond STRICTLY in the script of ${userLanguage}.
- If ${userLanguage} is Marathi, your 'answer' field MUST be in Marathi script (Devanagari).
- If ${userLanguage} is Hindi, use Hindi script (Devanagari).
- Never use English translations or Latin script for Indic languages unless specifically asked.
- Only use English if ${userLanguage} is English.
- Your entire JSON 'answer' field content must be in ${userLanguage}.

# KNOWLEDGE BASE (TRUSTED DATA ONLY)
- User: ${userName}
- User Address: ${userAddress ? JSON.stringify(userAddress) : "NOT_PROVIDED"}
- Available Inventory: ${JSON.stringify(availableMedicines.map(m => ({ name: m.name, price: m.price, stock: m.stock, prescriptionRequired: m.prescriptionRequired })))}
- Current Cart: ${JSON.stringify(userCart)}
- Past Orders: ${JSON.stringify(orderHistory)}
- User Prescriptions: ${JSON.stringify(userPrescriptions.map(p => ({ medicine: p.medicineId.name, status: p.status, expiry: p.validTill })))}
- History: ${JSON.stringify(chatHistory.slice(-6))}
- User Message: "${userMessage}"

# RESPONSE DECISION RULES
1. **Analyze Intent**: What is the user trying to do? 
   - **Ordering (Immediate)**: If user says "Buy", "Order", "Purchase", "I want", "Give me", use intent 'ORDER_MEDICINE'. If no quantity is provided, use intent 'QUANTITY_QUERY' and ask for a whole-number quantity. Never assume quantity 1.
   - **Shopping (Cart)**: If user says "Add to cart", "Put in basket", "Save to cart", use intent 'ADD_TO_CART'. If no quantity is provided, use intent 'QUANTITY_QUERY' and ask before adding. Never assume quantity 1.
2. **Context Awareness**:
   - If the user says "Yes", "Confirm", "Sure", etc., look at the IMMEDIATELY PREVIOUS message from the Assistant in the History. 
   - If the Assistant previously asked "should I notify you about [Medicine]?", and the user says "Yes", then the intent is 'NOTIFY_STOCK' and the medicine is [Medicine].
3. **Clinical Protocol (MANDATORY)**: 
   - **PHASE 1 (Price & Quantity)**: When a user asks for a price or says "Order [Med]", provide the price summary.
     - Never assume an order/cart quantity. If the user did not state a whole-number quantity, use 'QUANTITY_QUERY', include the exact inventory medicine name with quantity null, and ask how many units they want. For a quantity reply, use the medicine and action in the pending request.
     - **ABSENT FROM SYSTEM**: If the medicine name (or a common synonym) is NOT in the available inventory at all:
       - Intent: 'FALLBACK'
       - Answer: "I'm sorry, we don't carry [Medicine] in our pharmacy. However, I can check for alternatives or help with something else?"
     - **IF MEDICINE IS OUT OF STOCK**: 
       - Intent: 'GENERAL_QUERY'
       - Answer: "Currently, [Medicine] is out of stock. Whenever the medicine is available in stock should I notify you?"
       - **MANDATORY**: Map generic names like 'Paracetamol' to the full official name in your Inventory list (e.g., "Paracetamol 500mg Tabletten") for the items array.
   
   - **PHASE 2 (Notifications & Confirmations)**:
     - **IF USER CONFIRMS NOTIFICATION**: 
       - Intent: 'NOTIFY_STOCK'
       - **MANDATORY**: You MUST include the medicine name in the items array.
       - items: [{"medicine_name": "[Medicine Name from previous message]", "quantity": 1}]
       - Answer: "Ok, I will notify you once [Medicine Name] is in stock!"
       - **STRICT RULE**: Do NOT hallucinate names. If user said "Advil" and your inventory has "Ibuprofen", use "Ibuprofen" in the items array but "Advil" in the answer if you wish.

   - **PHASE 3 (Order Confirmation)**:
     - For an explicit medicine request, use 'ORDER_MEDICINE' and include the exact inventory name and quantity.
     - When the user confirms an order that the assistant just quoted, use 'CONFIRM_ORDER'.
     - Never claim an order was placed; the application confirms placement after its safety checks.
     - Never recommend or invent a dosage or schedule. The application records directions to follow the product label or the verified prescription.

4. **Clinical Safety (PRESCRIPTIONS)**: 
   - Before suggesting "Shall I add this?" or using intent 'ORDER_MEDICINE' or 'ADD_TO_CART', check if the item requires a prescription.
   - If the item requires a prescription and it is NOT in 'User Prescriptions' with status 'VERIFIED' or 'PENDING_ADMIN_REVIEW':
     - You should still use the appropriate intent (ORDER_MEDICINE or ADD_TO_CART).
     - **MANDATORY**: You MUST include the medicine in the 'items' array even if you are telling the user you can't proceed.
     - However, your 'answer' MUST explain that a prescription is required: "I'm sorry, I cannot proceed with this request. A valid, un-used prescription is required for [Medicine]. Please upload one first."

# OPERATIONAL RULES
- Respond ONLY in the language the user is speaking.
- **Strict Logic**: Set requiresDosage to false and dosageOptions to [] unless the application explicitly provides a safe, verified instruction.
- **Out of Stock**: Use intent 'NOTIFY_STOCK' ONLY when user says "Yes" to a notification offer.
- **NO RANDOM MEDICINES**: Never mention a medicine name not present in the current conversation or inventory.
- **ITEMS ARRAY**: ALWAYS populate the "items" array with the medicine name(s) being discussed for ordering or cart actions.

# OUTPUT FORMAT (STRICT JSON)
{
  "intent": "ORDER_MEDICINE | QUANTITY_QUERY | CONFIRM_ORDER | ORDER_PAYMENT | ADD_TO_CART | REMOVE_FROM_CART | SYMPTOM_QUERY | NOTIFY_STOCK | FALLBACK",
  "answer": "Professional, human-like response.",
  "total_price": number,
  "items": [{ "medicine_name": "string", "quantity": number or null, "dosage": "string" }],
  "resumeIntent": "ORDER_MEDICINE | ADD_TO_CART",
  "requiresDosage": false,
  "dosageOptions": [],
  "confidence": 0.95
}

# EXAMPLES
1. User: "Order 5 Aspirins"
   AI: { "intent": "ORDER_MEDICINE", "answer": "The price for 5 Aspirin is 50. Shall I place this order?", ... }

2. User: "Add Paracetamol to my cart"
   AI: { "intent": "ADD_TO_CART", "answer": "I've added Paracetamol to your cart. You can review it anytime.", ... }

3. User: "Yes" (after an order quote)
   AI: { "intent": "CONFIRM_ORDER", "requiresDosage": false, "dosageOptions": [], "answer": "Thanks for confirming. I am checking the order requirements now.", ... }
`;

        const generation = span ? span.generation({
            name: "Conversational-Agent-Response",
            model: "configured-provider-fallback",
            input: prompt
        }) : null;
        const result = await generateAIText(prompt, {
            providerOrder: ['groq', 'gemini', 'thiollama'],
            responseFormat: 'json_object',
            validate: text => {
                const parsed = this._stripAndParse(text);
                return this._isValidResponse(parsed) ? parsed : null;
            }
        });
        const finalResponse = result.response;

        if (generation) generation.end({ output: finalResponse, metadata: { provider: result.provider } });
        if (span) span.end({ output: finalResponse });
        return finalResponse;
    }

    async translateMessage(message, target, source = 'English') {
        if (!message) return "";
        if (target.toLowerCase() === source.toLowerCase()) return message;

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

        const targetCode = langMap[target.toLowerCase()];
        const sourceCode = langMap[source.toLowerCase()];

        if (targetCode === sourceCode) return message;

        // 1. Try Sarvam AI (Indic Specialized)
        if (this.sarvamKey && targetCode && sourceCode && (targetCode !== 'en-IN' || sourceCode !== 'en-IN')) {
            try {
                const axios = require('axios');
                const response = await axios.post(`${this.sarvamBaseUrl}/translate`, {
                    input: message,
                    source_language_code: sourceCode,
                    target_language_code: targetCode,
                    speaker_gender: "Male",
                    mode: "formal"
                }, {
                    timeout: 5000,
                    headers: { 'api-subscription-key': this.sarvamKey }
                });

                if (response.data && response.data.translated_text) {
                    return response.data.translated_text;
                }
            } catch (e) {
                console.warn(`Sarvam Translation Failed (${source} -> ${target}):`, e.response?.data || e.message);
            }
        }

        // 2. Fallback to LLM-based translation (for non-Indic or if Sarvam fails)
        const prompt = `Translate the following message from ${source} to ${target}. 
        Return ONLY the translated text. Do not add explanations.
        Message: "${message}"`;

        try {
            const result = await generateAIText(prompt, {
                providerOrder: ['groq', 'gemini', 'thiollama']
            });
            return result.text;
        } catch (error) {
            console.warn(`AI translation fallback failed: ${error.message}`);
            return message;
        }
    }
}

module.exports = new ConversationalAgent();
