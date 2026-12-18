const axios = require('axios');
const Groq = require('groq-sdk');
const ErrorHandler = require('./ErrorHandler');

const REQUEST_TIMEOUT_MS = 8000;
const TOTAL_TIMEOUT_MS = 15000;

async function requestProvider(provider, prompt, responseFormat, timeout) {
    if (provider === 'groq') {
        const client = new Groq({
            apiKey: process.env.GROQ_API_KEY,
            timeout,
            maxRetries: 0
        });
        const completion = await client.chat.completions.create({
            messages: [{ role: 'user', content: prompt }],
            model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
            temperature: 0.2,
            max_tokens: 1024,
            ...(responseFormat === 'json_object' ? { response_format: { type: 'json_object' } } : {})
        }, { timeout, maxRetries: 0 });

        return completion.choices[0]?.message?.content || '';
    }

    if (provider === 'gemini') {
        const response = await axios.post('https://generativelanguage.googleapis.com/v1beta/interactions', {
            model: process.env.GEMINI_MODEL || 'gemini-4-hydrogen',
            input: responseFormat === 'json_object'
                ? `${prompt}\nReturn only a valid JSON object. Do not include markdown fences.`
                : prompt,
            generation_config: { thinking_level: 'low' }
        }, {
            timeout,
            headers: {
                'x-goog-api-key': process.env.GEMINI_API_KEY,
                'Api-Revision': '2026-05-20',
                'Content-Type': 'application/json'
            }
        });

        return response.data.output_text || '';
    }

    if (provider === 'thiollama') {
        const response = await axios.post('https://api.thiollama.com/v1/chat/completions', {
            messages: [{ role: 'user', content: prompt }],
            model: process.env.THIOLLAMA_MODEL || 'llama-3.1-70b-instruct',
            temperature: 0.2,
            max_tokens: 1024,
            ...(responseFormat === 'json_object' ? { response_format: { type: 'json_object' } } : {})
        }, {
            timeout,
            headers: { Authorization: `Bearer ${process.env.THIOLLAMA_API_KEY}` }
        });

        return response.data.choices[0]?.message?.content || '';
    }

    throw new Error(`Unknown AI provider: ${provider}`);
}

async function generateAIText(prompt, {
    providerOrder = ['groq', 'gemini', 'thiollama'],
    responseFormat,
    validate
} = {}) {
    const configuredProviders = {
        groq: Boolean(process.env.GROQ_API_KEY),
        gemini: Boolean(process.env.GEMINI_API_KEY),
        thiollama: Boolean(process.env.THIOLLAMA_API_KEY)
    };
    const availableProviders = providerOrder.filter(provider => configuredProviders[provider]);

    if (availableProviders.length === 0) {
        throw new ErrorHandler('AI is unavailable because no model provider is configured.', 503);
    }

    const deadline = Date.now() + TOTAL_TIMEOUT_MS;
    for (const provider of availableProviders) {
        const remainingTime = deadline - Date.now();
        if (remainingTime <= 0) break;

        try {
            const timeout = Math.min(REQUEST_TIMEOUT_MS, remainingTime);
            const text = (await requestProvider(provider, prompt, responseFormat, timeout)).trim();
            const response = validate ? validate(text) : text;
            if (response === null || response === undefined || response === false || response === '') {
                throw new Error('Provider returned an empty or invalid response.');
            }

            return { text, response, provider };
        } catch (error) {
            const reason = error.response?.status
                ? `HTTP ${error.response.status}`
                : error.code || error.message;
            console.warn(`[AI] ${provider} provider failed: ${reason}`);
        }
    }

    throw new ErrorHandler(
        'AI providers are temporarily unavailable. Check network connectivity, configured provider keys, model access, and quota.',
        503
    );
}

module.exports = { generateAIText };
