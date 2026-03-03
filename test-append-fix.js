const fs = require('fs');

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
                        // Special handling for requests array: append new requests instead of replacing
                        if (finalKey === 'requests' && Array.isArray(entry.v)) {
                            if (!Array.isArray(target[finalKey])) {
                                target[finalKey] = entry.v;
                            } else {
                                const existing = target[finalKey];
                                const incoming = entry.v;
                                incoming.forEach((item) => {
                                    if (item !== null && item !== undefined) {
                                        existing.push(item);
                                    }
                                });
                            }
                        } else {
                            target[finalKey] = entry.v;
                        }
                    }
                }
            } catch (e) {}
        }
        
        return state;
    } catch (e) {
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
    
    let withMessage = 0;
    nonNullRequests.forEach(req => {
        if (req.message && req.message.text) {
            withMessage++;
        }
    });
    console.log('Requests with message.text:', withMessage);
    
    console.log('\nFirst 10 non-null requests:');
    for (let i = 0; i < Math.min(10, nonNullRequests.length); i++) {
        const req = nonNullRequests[i];
        console.log(`\nRequest ${i}:`);
        if (req.message && req.message.text) {
            const preview = typeof req.message.text === 'string' ? req.message.text : JSON.stringify(req.message.text);
            console.log('  Message:', preview.substring(0, 100).replace(/\n/g, ' '));
        } else {
            console.log('  NO MESSAGE');
        }
    }
}
