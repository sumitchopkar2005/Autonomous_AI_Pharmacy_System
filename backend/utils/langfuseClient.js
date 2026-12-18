const dotenv = require("dotenv");

dotenv.config();

if (process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY) {
    console.warn('[Langfuse] Tracing disabled: langfuse-node v3 uses a retired ingestion API. Upgrade to the OpenTelemetry-based SDK before re-enabling tracing.');
}

module.exports = null;
