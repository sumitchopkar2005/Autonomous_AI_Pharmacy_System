const jwt = require('jsonwebtoken');
const { verifyToken, verifyAdmin } = require('../middleware/auth');
jest.mock('../utils/langfuseClient', () => null);
jest.mock('../utils/aiProvider', () => ({ generateAIText: jest.fn() }));
const { generateAIText } = require('../utils/aiProvider');
const conversationalAgent = require('../Agents/ConversationalAgent');

describe('authentication middleware', () => {
    const originalJwtSecret = process.env.JWT_SECRET;

    beforeEach(() => {
        process.env.JWT_SECRET = 'test-jwt-secret';
        generateAIText.mockClear();
    });

    afterAll(() => {
        if (originalJwtSecret === undefined) {
            delete process.env.JWT_SECRET;
        } else {
            process.env.JWT_SECRET = originalJwtSecret;
        }
    });

    test('rejects a request without a bearer token', () => {
        const req = { header: () => undefined };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const next = jest.fn();

        verifyToken(req, res, next);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json).toHaveBeenCalledWith({ error: 'Access denied. No token provided.' });
        expect(next).not.toHaveBeenCalled();
    });

    test('attaches the verified claims and continues', () => {
        const claims = { id: 'user-id', role: 'ADMIN' };
        const token = jwt.sign(claims, process.env.JWT_SECRET);
        const req = { header: () => `Bearer ${token}` };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const next = jest.fn();

        verifyToken(req, res, next);

        expect(req.user).toMatchObject(claims);
        expect(next).toHaveBeenCalledTimes(1);
        expect(res.status).not.toHaveBeenCalled();
    });

    test('rejects an invalid token', () => {
        const req = { header: () => 'Bearer invalid-token' };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const next = jest.fn();
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

        verifyToken(req, res, next);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json).toHaveBeenCalledWith({ error: 'Invalid token.' });
        expect(next).not.toHaveBeenCalled();
        consoleError.mockRestore();
    });

    test('allows only admins through the admin guard', () => {
        const next = jest.fn();
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

        verifyAdmin({ user: { role: 'ADMIN' } }, res, next);
        expect(next).toHaveBeenCalledTimes(1);

        const deniedNext = jest.fn();
        verifyAdmin({ user: { role: 'USER' } }, res, deniedNext);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({ error: 'Access denied. Admin role required.' });
        expect(deniedNext).not.toHaveBeenCalled();
    });

    test('answers simple greetings without calling an AI provider', async () => {
        const result = await conversationalAgent.processMessage(
            'Hello',
            [],
            [],
            [],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'GENERAL_QUERY',
            requiresDosage: false,
            confidence: 1
        });
        expect(result.answer).toContain('medicine availability');
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('matches a requested strength stored separately from the medicine name', async () => {
        const result = await conversationalAgent.processMessage(
            'I want paracetamol 500 mg',
            [],
            [],
            [{ name: 'Paracetamol', dosage: '500 mg', stock: 50, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'QUANTITY_QUERY',
            items: [{ medicine_name: 'Paracetamol', quantity: null }]
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('answers inventory price and stock questions from current inventory without an AI provider', async () => {
        const result = await conversationalAgent.processMessage(
            'Is paracetamol available and what is its price?',
            [],
            [],
            [{ name: 'Paracetamol', stock: 12, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'GENERAL_QUERY',
            confidence: 1
        });
        expect(result.answer).toContain('Current stock: 12');
        expect(result.answer).toContain('Price: ₹35');
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('rejects zero in a quantity reply and asks again', async () => {
        const pendingOrder = {
            status: 'AWAITING_QUANTITY',
            pendingOrderData: {
                resumeIntent: 'ORDER_MEDICINE',
                items: [{ medicine_name: 'Paracetamol', quantity: null }]
            }
        };
        const result = await conversationalAgent.processMessage(
            '0',
            [],
            [],
            [{ name: 'Paracetamol', stock: 50, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User',
            null,
            null,
            null,
            'English',
            pendingOrder
        );

        expect(result).toMatchObject({
            intent: 'QUANTITY_QUERY',
            items: [{ medicine_name: 'Paracetamol', quantity: null }]
        });
        expect(result.answer).toContain('greater than zero');
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('does not claim an unknown medicine is in inventory', async () => {
        const result = await conversationalAgent.processMessage(
            'Is unknown medicine available?',
            [],
            [],
            [{ name: 'Paracetamol', stock: 12, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result.intent).toBe('FALLBACK');
        expect(result.answer).toContain("couldn't match that medicine");
    });

    test('asks for quantity instead of defaulting a medicine order to one', async () => {
        const result = await conversationalAgent.processMessage(
            'I want paracetamol',
            [],
            [],
            [{ name: 'Paracetamol 500mg Tablets', stock: 50, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'QUANTITY_QUERY',
            resumeIntent: 'ORDER_MEDICINE',
            items: [{ medicine_name: 'Paracetamol 500mg Tablets', quantity: null }]
        });
        expect(result.answer).toContain('How many');
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('uses an explicitly requested quantity in a medicine order', async () => {
        const result = await conversationalAgent.processMessage(
            'I want 3 paracetamol',
            [],
            [],
            [{ name: 'Paracetamol', stock: 50, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'ORDER_MEDICINE',
            total_price: 105,
            items: [{ medicine_name: 'Paracetamol', quantity: 3 }]
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('extracts quantity when the user states it after the medicine strength', async () => {
        const result = await conversationalAgent.processMessage(
            'I want paracetamol 500 mg, 3 tablets',
            [],
            [],
            [{
                name: 'Paracetamol 500mg Tablets',
                stock: 50,
                price: 35,
                prescriptionRequired: false
            }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'ORDER_MEDICINE',
            total_price: 105,
            items: [{ medicine_name: 'Paracetamol 500mg Tablets', quantity: 3 }]
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('continues a medicine request after the user replies with a quantity', async () => {
        const pendingOrder = {
            status: 'AWAITING_QUANTITY',
            pendingOrderData: {
                resumeIntent: 'ORDER_MEDICINE',
                items: [{ medicine_name: 'Paracetamol', quantity: null }]
            }
        };
        const result = await conversationalAgent.processMessage(
            '3',
            [],
            [],
            [{ name: 'Paracetamol', stock: 50, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User',
            null,
            null,
            null,
            'English',
            pendingOrder
        );

        expect(result).toMatchObject({
            intent: 'ORDER_MEDICINE',
            total_price: 105,
            items: [{ medicine_name: 'Paracetamol', quantity: 3 }]
        });
        expect(result.answer).toContain('Would you like me to prepare this order for confirmation?');
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('resumes a pending cart request with the requested quantity', async () => {
        const pendingOrder = {
            status: 'AWAITING_QUANTITY',
            pendingOrderData: {
                resumeIntent: 'ADD_TO_CART',
                items: [{ medicine_name: 'Paracetamol', quantity: null }]
            }
        };
        const result = await conversationalAgent.processMessage(
            'two tablets',
            [],
            [],
            [{ name: 'Paracetamol', stock: 50, price: 35, unitType: 'tablets', prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User',
            null,
            null,
            null,
            'English',
            pendingOrder
        );

        expect(result).toMatchObject({
            intent: 'ADD_TO_CART',
            total_price: 70,
            items: [{ medicine_name: 'Paracetamol', quantity: 2 }]
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('asks the user to choose when a generic request matches multiple strengths', async () => {
        const result = await conversationalAgent.processMessage(
            'I want paracetamol',
            [],
            [],
            [
                { name: 'Paracetamol 500mg Tablets', stock: 50, price: 35, prescriptionRequired: false },
                { name: 'Paracetamol 650mg Tablets', stock: 30, price: 40, prescriptionRequired: false }
            ],
            [],
            { items: [] },
            'Test User'
        );

        expect(result.intent).toBe('FALLBACK');
        expect(result.answer).toContain('specify the strength');
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('uses the requested strength but still asks for the order quantity', async () => {
        const result = await conversationalAgent.processMessage(
            'I want paracetamol 500 mg',
            [],
            [],
            [
                { name: 'Paracetamol 500mg Tablets', stock: 50, price: 35, prescriptionRequired: false },
                { name: 'Paracetamol 650mg Tablets', stock: 30, price: 40, prescriptionRequired: false }
            ],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'QUANTITY_QUERY',
            items: [{ medicine_name: 'Paracetamol 500mg Tablets', quantity: null }]
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('asks quantity for a medicine matched using its configured alternate name', async () => {
        const result = await conversationalAgent.processMessage(
            'I want paracetamol',
            [],
            [],
            [{
                name: 'Pain Relief 500mg Tablets',
                alternateNames: ['Paracetamol'],
                stock: 50,
                price: 35,
                prescriptionRequired: false
            }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'QUANTITY_QUERY',
            items: [{ medicine_name: 'Pain Relief 500mg Tablets', quantity: null }]
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('asks for quantity before adding a medicine to the cart', async () => {
        const result = await conversationalAgent.processMessage(
            'Add paracetamol to my cart',
            [],
            [],
            [{ name: 'Paracetamol', stock: 50, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'QUANTITY_QUERY',
            resumeIntent: 'ADD_TO_CART',
            items: [{ medicine_name: 'Paracetamol', quantity: null }]
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('recognizes explicit cart requests without an AI provider', async () => {
        const result = await conversationalAgent.processMessage(
            'Add 2 Paracetamol to my cart',
            [],
            [],
            [{ name: 'Paracetamol', stock: 50, price: 35, prescriptionRequired: false }],
            [],
            { items: [] },
            'Test User'
        );

        expect(result).toMatchObject({
            intent: 'ADD_TO_CART',
            total_price: 70,
            items: [{ medicine_name: 'Paracetamol', quantity: 2 }]
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });

    test('confirms the pending quoted order without an AI provider', async () => {
        const pendingOrder = {
            pendingOrderData: {
                items: [{ medicine_name: 'Paracetamol', quantity: 1 }]
            }
        };
        const result = await conversationalAgent.processMessage(
            'Yes',
            [{ role: 'ai', content: '1 Paracetamol costs ₹35. Would you like me to prepare this order for confirmation?' }],
            [],
            [],
            [],
            { items: [] },
            'Test User',
            null,
            null,
            null,
            'English',
            pendingOrder
        );

        expect(result).toMatchObject({
            intent: 'CONFIRM_ORDER',
            items: [{ medicine_name: 'Paracetamol', quantity: 1 }],
            requiresDosage: false
        });
        expect(generateAIText).not.toHaveBeenCalled();
    });
});
