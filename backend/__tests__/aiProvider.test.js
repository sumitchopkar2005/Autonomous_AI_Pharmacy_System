const mockGroqCreate = jest.fn();
const mockAxiosPost = jest.fn();

jest.mock('groq-sdk', () => jest.fn().mockImplementation(() => ({
    chat: {
        completions: {
            create: mockGroqCreate
        }
    }
})));
jest.mock('axios', () => ({ post: mockAxiosPost }));

const Groq = require('groq-sdk');
const { generateAIText } = require('../utils/aiProvider');
const aiAdminController = require('../controller/aiAdminController');

describe('AI provider fallback', () => {
    const originalKeys = {
        GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        GROQ_API_KEY: process.env.GROQ_API_KEY,
        THIOLLAMA_API_KEY: process.env.THIOLLAMA_API_KEY
    };

    beforeEach(() => {
        process.env.GEMINI_API_KEY = 'test-gemini-key';
        process.env.GROQ_API_KEY = 'test-groq-key';
        delete process.env.THIOLLAMA_API_KEY;
        mockGroqCreate.mockReset().mockResolvedValue({
            choices: [{ message: { content: '{"answer":"ready"}' } }]
        });
        mockAxiosPost.mockReset().mockRejectedValue(Object.assign(new Error('connection failed'), { code: 'ECONNREFUSED' }));
        Groq.mockClear();
    });

    afterAll(() => {
        for (const [key, value] of Object.entries(originalKeys)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    test('falls back from a failed Gemini request and applies a bounded request timeout', async () => {
        const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const result = await generateAIText('test prompt', {
                providerOrder: ['gemini', 'groq'],
                responseFormat: 'json_object',
                validate: text => JSON.parse(text)
            });

            expect(result).toMatchObject({
                response: { answer: 'ready' },
                provider: 'groq'
            });
            expect(mockAxiosPost).toHaveBeenCalledWith(
                'https://generativelanguage.googleapis.com/v1beta/interactions',
                expect.objectContaining({
                    model: 'gemini-4-hydrogen',
                    input: expect.stringContaining('test prompt'),
                    generation_config: { thinking_level: 'low' }
                }),
                expect.objectContaining({
                    timeout: 8000,
                    headers: expect.objectContaining({
                        'x-goog-api-key': 'test-gemini-key',
                        'Api-Revision': '2026-05-20'
                    })
                })
            );
            expect(mockGroqCreate).toHaveBeenCalledWith(
                expect.objectContaining({
                    model: 'openai/gpt-oss-20b',
                    response_format: { type: 'json_object' }
                }),
                { timeout: 8000, maxRetries: 0 }
            );
        } finally {
            warning.mockRestore();
        }
    });

    test('returns an explicit unavailable error when no provider is configured', async () => {
        delete process.env.GEMINI_API_KEY;
        delete process.env.GROQ_API_KEY;

        await expect(generateAIText('test prompt')).rejects.toMatchObject({ statusCode: 503 });
        expect(mockAxiosPost).not.toHaveBeenCalled();
        expect(mockGroqCreate).not.toHaveBeenCalled();
    });

    test('uses the Gemini Interactions API and returns its output text', async () => {
        delete process.env.GROQ_API_KEY;
        mockAxiosPost.mockResolvedValue({ data: { output_text: 'Gemini response' } });

        const result = await generateAIText('test prompt', { providerOrder: ['gemini'] });

        expect(result).toMatchObject({ text: 'Gemini response', provider: 'gemini' });
        expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    });

    test('answers admin greetings without contacting an AI provider', async () => {
        const response = { json: jest.fn() };

        await aiAdminController.processAIChat(
            { body: { message: 'hello' } },
            response,
            jest.fn()
        );

        expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            data: expect.objectContaining({ content: expect.stringContaining('pharmacy reports') })
        }));
        expect(mockAxiosPost).not.toHaveBeenCalled();
        expect(mockGroqCreate).not.toHaveBeenCalled();
    });
});
