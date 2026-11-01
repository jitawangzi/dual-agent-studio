'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
function deepFreeze(value) {
    if (value && typeof value === 'object') {
        for (const child of Object.values(value)) deepFreeze(child);
        Object.freeze(value);
    }
    return value;
}
function reviewOutput(kind = 'review') {
    if (!['review', 'targeted', 'whole'].includes(kind)) throw new Error('INVALID_AGY_REVIEW_SCHEMA: Unknown review output kind.');
    // Read once per call: schema and digest must describe the same current bytes
    // even in a long-lived workflow process. Each caller gets its own frozen tree.
    const bytes = fs.readFileSync(path.join(__dirname, 'agy-review-output.json'));
    const contracts = JSON.parse(bytes);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const familyPolicy = `agy-review-output:${digest}`;
    // Native sessions bind the family; cached progress binds the precise kind.
    return { schema: deepFreeze(contracts[kind]), familyPolicy, policy: `${familyPolicy}:${kind}` };
}
module.exports = { reviewOutput };
