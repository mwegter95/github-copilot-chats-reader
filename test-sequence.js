const fs = require('fs');
const path = '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/fcc20906361594561f162b3ca67d5e76/chatSessions/fcc1850a-cecc-4d1e-bbd5-31513c7312e1.jsonl';
const content = fs.readFileSync(path, 'utf8');
const lines = content.split('\n').filter(l => l.trim());

// Show the sequence: each kind=2 k=["requests"] followed by what index the next deep operations use
let lastK2ReqLine = -1;
lines.forEach((line, i) => {
    try {
        const e = JSON.parse(line);
        if (e.kind === 2 && e.k && e.k[0] === 'requests' && e.k.length === 1) {
            lastK2ReqLine = i + 1;
        }
        if ((e.kind === 1 || e.kind === 2) && e.k && e.k[0] === 'requests' && typeof e.k[1] === 'number' && e.k.length >= 3) {
            // Only print the first deep op after each kind=2
            if (lastK2ReqLine > 0) {
                console.log(`After kind=2 at line ${lastK2ReqLine}: first deep op at line ${i+1} uses index ${e.k[1]}, path=${JSON.stringify(e.k.slice(0,3))}`);
                lastK2ReqLine = -1; // reset
            }
        }
    } catch(ex){}
});
