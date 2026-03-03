const fs = require('fs');

function parseJsonl(content) {
    try {
        const lines = content.split('\n').filter(line => line.trim());
        if (lines.length === 0) return null;

        let state = {};
        let lineNum = 0;
        
        for (const line of lines) {
            lineNum++;
            try {
                const entry = JSON.parse(line);
                
                if (entry.kind === 0) {
                    state = entry.v || {};
                } else if (entry.kind === 1 && entry.k && entry.v !== undefined) {
                    const keyPath = entry.k;
                    // Track when we're updating requests array
                    if (keyPath[0] === 'requests' && typeof keyPath[1] === 'number') {
                        console.log(`Line ${lineNum}: kind=1 updating requests[${keyPath[1]}], current array length: ${state.requests ? state.requests.length : 0}`);
                    }
                    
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
                    // Track when we're replacing requests array
                    if (keyPath[0] === 'requests' && keyPath.length === 1) {
                        console.log(`Line ${lineNum}: kind=2 REPLACING requests array, new length: ${Array.isArray(entry.v) ? entry.v.length : 'not array'}`);
                    }
                    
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
                }
            } catch (e) {
                console.warn('Failed to parse JSONL line:', e);
            }
        }
        
        return state;
    } catch (e) {
        console.error('Parse error:', e);
        return null;
    }
}

const path = '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/fcc20906361594561f162b3ca67d5e76/chatSessions/fcc1850a-cecc-4d1e-bbd5-31513c7312e1.jsonl';
const content = fs.readFileSync(path, 'utf8');
console.log('Parsing JSONL with debug output (last 100 lines only):\n');

// Only show last 100 lines of operations
const lines = content.split('\n').filter(line => line.trim());
const truncatedContent = lines.slice(-100).join('\n');
const chatData = parseJsonl(truncatedContent);
