'use strict';

const AGY_PROVIDERS = ['antigravity', 'agy1'];

function isAgyProvider(provider) {
    return AGY_PROVIDERS.includes(String(provider || '').trim().toLowerCase());
}

function agyCliCommand(provider) {
    return String(provider || '').trim().toLowerCase() === 'agy1' ? 'agy1' : 'agy';
}

module.exports = {
    AGY_PROVIDERS,
    isAgyProvider,
    agyCliCommand
};
