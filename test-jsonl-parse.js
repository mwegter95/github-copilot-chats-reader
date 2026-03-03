const fs = require('fs');
const path = '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/fcc20906361594561f162b3ca67d5e76/chatSessions/fcc1850a-cecc-4d1e-bbd5-31513c7312e1.jsonl';
const content = fs.readFileSync(path, 'utf8');
const lines = content.split('\n').filter(line => line.trim());
console.log('Total lines:', lines.length);

// Find all kind=2 operations for requests
const kind2Requests = [];
lines.forEach((line, idx) => {
  try {
    const entry = JSON.parse(line);
    if (entry.kind === 2 && entry.k && entry.k[0] === 'requests') {
      kind2Requests.push({ lineNum: idx + 1, arrayLength: entry.v ? entry.v.length : 0 });
    }
  } catch (e) {}
});
console.log('\nkind=2 requests operations:');
console.log(JSON.stringify(kind2Requests, null, 2));

// Check max array index referenced after line 658
let maxIndex = -1;
lines.slice(658).forEach((line, idx) => {
  try {
    const entry = JSON.parse(line);
    if (entry.k && entry.k[0] === 'requests' && typeof entry.k[1] === 'number') {
      if (entry.k[1] > maxIndex) maxIndex = entry.k[1];
    }
  } catch (e) {}
});
console.log('\nMax requests array index after line 658:', maxIndex);
