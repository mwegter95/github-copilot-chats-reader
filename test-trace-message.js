const fs = require('fs');

const path = '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/fcc20906361594561f162b3ca67d5e76/chatSessions/fcc1850a-cecc-4d1e-bbd5-31513c7312e1.jsonl';
const content = fs.readFileSync(path, 'utf8');
const lines = content.split('\n').filter(line => line.trim());

console.log('Searching for message field updates in JSONL...\n');

// Find all operations that set or update the message field
let messageOps = [];
lines.forEach((line, lineIdx) => {
    try {
        const entry = JSON.parse(line);
        if (entry.k) {
            // Check if this operation touches a message field
            const keyPath = entry.k;
            if (keyPath.includes('message') || (keyPath[0] === 'requests' && keyPath[2] === 'message')) {
                messageOps.push({
                    line: lineIdx + 1,
                    kind: entry.kind,
                    keyPath: keyPath,
                    hasValue: entry.v !== undefined
                });
            }
        }
    } catch (e) {}
});

console.log(`Found ${messageOps.length} operations touching message fields`);
console.log('\nFirst 20:');
messageOps.slice(0, 20).forEach(op => {
    console.log(`Line ${op.line}: kind=${op.kind}, keyPath=[${op.keyPath.join(', ')}]`);
});

// Check first kind=2 operation for requests array
console.log('\n\nChecking first few kind=2 operations for requests array:');
let count = 0;
lines.forEach((line, lineIdx) => {
    if (count >= 3) return;
    try {
        const entry = JSON.parse(line);
        if (entry.kind === 2 && entry.k && entry.k[0] === 'requests' && entry.k.length === 1) {
            count++;
            console.log(`\nLine ${lineIdx + 1}:`);
            console.log(`  Array length: ${entry.v ? entry.v.length : 0}`);
            if (entry.v && entry.v.length > 0 && entry.v[0]) {
                console.log(`  First element keys: ${Object.keys(entry.v[0])}`);
                console.log(`  First element has message: ${!!entry.v[0].message}`);
            }
        }
    } catch (e) {}
});
