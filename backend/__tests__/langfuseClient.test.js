jest.mock('dotenv', () => ({ config: jest.fn() }));

describe('Langfuse tracing client', () => {
    const originalPublicKey = process.env.LANGFUSE_PUBLIC_KEY;
    const originalSecretKey = process.env.LANGFUSE_SECRET_KEY;

    afterAll(() => {
        if (originalPublicKey === undefined) delete process.env.LANGFUSE_PUBLIC_KEY;
        else process.env.LANGFUSE_PUBLIC_KEY = originalPublicKey;
        if (originalSecretKey === undefined) delete process.env.LANGFUSE_SECRET_KEY;
        else process.env.LANGFUSE_SECRET_KEY = originalSecretKey;
    });

    test('disables the retired v3 ingestion client even when keys are configured', () => {
        process.env.LANGFUSE_PUBLIC_KEY = 'test-public-key';
        process.env.LANGFUSE_SECRET_KEY = 'test-secret-key';
        jest.resetModules();
        const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            expect(require('../utils/langfuseClient')).toBeNull();
            expect(warning).toHaveBeenCalledWith(expect.stringContaining('retired ingestion API'));
        } finally {
            warning.mockRestore();
        }
    });
});
