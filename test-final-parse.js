const fs = require('fs');

// Copy of the actual parseJsonl from script.js
function parseJsonl(content) {
    try {
        const lines = content.split('\n').filter(line => line.trim());
        if (lines.length === 0) return null;

        let state = {};
        
        for (const line of lines) {
            try {
                const entry = JSON.parse(line);
                
                if (entry.kind === 0) {
                    state = entry.v || {};
                } else if (entry.kind === 1 && entry.k && entry.v !== undefined) {
                    const keyPath = entry.k;
                    let target = state;
                    for (let i = 0; i < keyPath.length - 1; i++) {
                        const key = keyPath[i];
                        if (typeof key === 'number' || /^\d+$/.test(key)) {
                            const idx = typeof key === 'number' ? key : parseInt(key, 10);
                            if (!Array.isArray(target)) target = [];
                            while (target.length <= idx) target.push(null);
                            if (target[idx] === null || target[idx] === undefined) {
                                target[idx] = {};
                            }
                            target = target[idx];
                        } else {
                            if (!target[key]) target[key] = {};
                            target = target[key];
                        }
                    }
                    const finalKey = keyPath[keyPath.length - 1];
                    if (typeof finalKey === 'number' || /^\d+$/.test(finalKey)) {
                        const idx = typeof finalKey === 'number' ? finalKey : parseInt(finalKey, 10);
                        if (!Array.isArray(target)) target = [];
                        while (target.length <= idx) target.push(null);
                        target[idx] = entry.v;
                    } else {
                        target[finalKey] = entry.v;
                    }
                } else if (entry.kind === 2 && entry.k && entry.v !== undefined) {
                    const keyPath = entry.k;
                    let target = state;
                    for (let i = 0; i < keyPath.length - 1; i++) {
                        const key = keyPath[i];
                        if (typeof key === 'number' || /^\d+$/.test(key)) {
                            const idx = typeof key === 'number' ? key : parseInt(key, 10);
                            if (!Array.isArray(target)) target = [];
                            while (target.length <= idx) target.push(null);
                            if (target[idx] === null || target[idx] === undefined) {
                                target[idx] = {};
                            }
                            target = target[idx];
                        } else {
                            if (!target[key]) target[key] = {};
                            target = target[key];
                        }
                    }
                    const finalKey = keyPath[keyPath.length - 1];
                    if (typeof finalKey === 'number' || /^\d+$/.test(finalKey)) {
                        const idx = typeof finalKey === 'number' ? finalKey : parseInt(finalKey, 10);
                        if (!Array.isArray(target)) target = [];
                        while (target.length <= idx) target.push(null);
                        target[idx] = entry.v;
                    } else {
                        // Special handling for requests array: merge instead of replace
                        if (finalKey === 'requests' && Array.isArray(entry.v) && Array.isArray(target[finalKey])) {
                            const existing = target[finalKey];
                            const incoming = entry.v;
                            incoming.forEach((item, idx) => {
                                if (item !== null && item !== undefined) {
                                    existing[idx] = item;
                                }
                            });
                        } else {
                            target[finalKey] = entry.v;
                        }
                    }
                }
            } catch (e) {
                console.warn('Failed to parse JSONL line:', e);
            }
        }
        
        return state;
    } catch (e) {
        console.error('Failed to parse JSONL content:', e);
        return null;
    }
}

const path = '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/fcc20906361594561f162b3ca67d5e76/chatSessions/fcc1850a-cecc-4d1e-bbd5-31513c7312e1.jsonl';
const content = fs.readFileSync(path, 'utf8');
const chatData = parseJsonl(content);

if (chatData && chatData.requests) {
    const nonNullRequests = chatData.requests.filter(r => r !== null && r !== undefined);
    console.log('Total requests:', chatData.requests.length);
    console.log('Non-null requests:', nonNullRequests.length);
    
    let messageCount = 0;
    for (const request of nonNullRequests) {
        if (request.message && request.message.text) {
            messageCount++;
        }
    }
    console.log('Requests with message.text:', messageCount);
    
    // Show a few samples
    console.log('\nFirst 5 non-null requests:');
   for (let i = 0; i < Math.min(5, nonNullRequests.length); i++) {
        const req = nonNullRequests[i];
        console.log(`\nRequest ${i}:`);
        console.log('  Has message:', !!req.message);
        console.log('  Has message.text:', !!(req.message && req.message.text));
        if (req.message && req.message.text) {
            const text = typeof req.message.text === 'string' ? req.message.text : JSON.stringify(req.message.text);
            console.log('  Message preview:', text.substring(0, 80));
        }
        console.log('  Has response:', !!req.response);
        if (req.response) {
            console.log('  Response length:', Array.isArray(req.response) ? req.response.length : 'not array');
        }
    }
}
