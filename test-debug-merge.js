const fs = require('fs');

function parseJsonl(content) {
    try {
        const lines = content.split('\n').filter(line => line.trim());
        if (lines.length === 0) return null;

        let state = {};
        let kind2RequestsCount = 0;
        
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
                        if (finalKey === 'requests' && Array.isArray(entry.v) && Array.isArray(target[finalKey])) {
                            kind2RequestsCount++;
                            const existing = target[finalKey];
                            const incoming = entry.v;
                            console.log(`kind=2 merge #${kind2RequestsCount}: existing length=${existing.length}, incoming length=${incoming.length}`);
                            if (incoming.length > 0 && incoming[0]) {
                                console.log(`  incoming[0] has message: ${!!incoming[0].message}`);
                            }
                            incoming.forEach((item, idx) => {
                                if (item !== null && item !== undefined) {
                                    const hadMessage = existing[idx] && existing[idx].message;
                                    existing[idx] = item;
                                    console.log(`  Merged index ${idx}, had message before: ${!!hadMessage}, has message after: ${!!item.message}`);
                                }
                            });
                        } else {
                            if (finalKey === 'requests') {
                                console.log(`kind=2 REPLACE: existing is array: ${Array.isArray(target[finalKey])}, incoming length: ${Array.isArray(entry.v) ? entry.v.length : 'not array'}`);
                            }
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

console.log('\n=== FINAL RESULT ===');
if (chatData && chatData.requests) {
    const nonNull = chatData.requests.filter(r => r !== null && r !== undefined);
    const withMessage = nonNull.filter(r => r.message && r.message.text);
    console.log(`Total: ${chatData.requests.length}, Non-null: ${nonNull.length}, With message: ${withMessage.length}`);
}
