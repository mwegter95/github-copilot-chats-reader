const fs = require('fs');
const path = '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/fcc20906361594561f162b3ca67d5e76/chatSessions/fcc1850a-cecc-4d1e-bbd5-31513c7312e1.jsonl';
const content = fs.readFileSync(path, 'utf8');
const lines = content.split('\n').filter(l => l.trim());

// The JSONL format works like this:
// kind=2 k=["requests"] v=[...] → replaces the entire requests array
// kind=1 k=["requests", N, ...] → updates a property on requests[N]
// kind=2 k=["requests", N, "response"] → replaces requests[N].response with new array

// The original VS Code format expects kind=2 k=["requests"] to REPLACE the array each time.
// Each replacement contains ALL current requests (not just the new one).
// Let's verify this by checking the LARGEST array in any kind=2 k=["requests"] operation:

let maxArrayLen = 0;
let maxArrayLine = 0;
let allK2RequestsLengths = [];

lines.forEach((line, i) => {
    try {
        const e = JSON.parse(line);
        if (e.kind === 2 && e.k && e.k[0] === 'requests' && e.k.length === 1) {
            const len = Array.isArray(e.v) ? e.v.length : 0;
            allK2RequestsLengths.push({ line: i + 1, len });
            if (len > maxArrayLen) {
                maxArrayLen = len;
                maxArrayLine = i + 1;
            }
        }
    } catch(ex){}
});

console.log('Largest kind=2 k=["requests"] array has', maxArrayLen, 'elements at line', maxArrayLine);
console.log('\nLast 10 kind=2 k=["requests"] operations:');
allK2RequestsLengths.slice(-10).forEach(({ line, len }) => {
    console.log(`  Line ${line}: ${len} elements`);
});

// Now check: does each kind=2 k=["requests"] contain 1 element or the full array?
// If they ALL have 1 element, then the format is "incremental append"
// If lengths grow, then the format is "full state snapshot"
const allOne = allK2RequestsLengths.every(({ len }) => len === 1);
console.log('\nAll kind=2 requests operations have length 1:', allOne);

// Check what indices kind=1 and kind=2 deeper operations reference
let maxDeepIndex = -1;
lines.forEach((line, i) => {
    try {
        const e = JSON.parse(line);
        if ((e.kind === 1 || e.kind === 2) && e.k && e.k[0] === 'requests' && typeof e.k[1] === 'number') {
            if (e.k[1] > maxDeepIndex) maxDeepIndex = e.k[1];
        }
    } catch(ex){}
});
console.log('\nMax array index referenced in deeper operations:', maxDeepIndex);

// Check how many unique request indices are referenced
const uniqueIndices = new Set();
lines.forEach((line) => {
    try {
        const e = JSON.parse(line);
        if ((e.kind === 1 || e.kind === 2) && e.k && e.k[0] === 'requests' && typeof e.k[1] === 'number') {
            uniqueIndices.add(e.k[1]);
        }
    } catch(ex){}
});
console.log('Unique request indices referenced:', uniqueIndices.size);
console.log('Indices:', [...uniqueIndices].sort((a, b) => a - b).join(', '));
