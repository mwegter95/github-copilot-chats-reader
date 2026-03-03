const fs = require('fs');

// Parse JSONL file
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
                            if (idx > target.length + 100) break;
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
                        if (idx <= target.length + 100) {
                            while (target.length <= idx) target.push(null);
                            target[idx] = entry.v;
                        }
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
            } catch (e) {}
        }
        
        return state;
    } catch (e) {
        return null;
    }
}

const jsonlPath = '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/fcc20906361594561f162b3ca67d5e76/chatSessions/fcc1850a-cecc-4d1e-bbd5-31513c7312e1.jsonl';
const jsonPath = '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/a601110543c75ca8851c3abab9cdc94a/chatSessions/54279bdc-e2c1-45ff-a64c-d44f8145273f.json';

console.log('=== JSONL FILE ===');
const jsonlContent = fs.readFileSync(jsonlPath, 'utf8');
const jsonlData = parseJsonl(jsonlContent);
if (jsonlData && jsonlData.requests) {
    console.log('Total requests:', jsonlData.requests.length);
    console.log('Non-null requests:', jsonlData.requests.filter(r => r !== null && r !== undefined).length);
    const firstNonNull = jsonlData.requests.find(r => r !== null && r !== undefined);
    if (firstNonNull) {
        console.log('First non-null request keys:', Object.keys(firstNonNull));
        console.log('Has .message field:', !!firstNonNull.message);
        console.log('Has .request field:', !!firstNonNull.request);
        console.log('Has .response field:', !!firstNonNull.response);
        if (firstNonNull.message) {
            console.log('.message type:', typeof firstNonNull.message);
            if (typeof firstNonNull.message === 'object') {
                console.log('.message keys:', Object.keys(firstNonNull.message));
            }
        }
    }
}

console.log('\n=== JSON FILE ===');
const jsonContent = fs.readFileSync(jsonPath, 'utf8');
const jsonData = JSON.parse(jsonContent);
if (jsonData && jsonData.requests) {
    console.log('Total requests:', jsonData.requests.length);
    console.log('First request keys:', Object.keys(jsonData.requests[0]));
    console.log('Has .message field:', !!jsonData.requests[0].message);
    console.log('Has .request field:', !!jsonData.requests[0].request);
    console.log('Has .response field:', !!jsonData.requests[0].response);
    if (jsonData.requests[0].message) {
        console.log('.message type:', typeof jsonData.requests[0].message);
        if (typeof jsonData.requests[0].message === 'object') {
            console.log('.message keys:', Object.keys(jsonData.requests[0].message));
        }
    }
}
