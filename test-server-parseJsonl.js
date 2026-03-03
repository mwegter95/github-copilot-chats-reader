const fs = require('fs');
const path = require('path');

// Extract parseJsonl from watch-server.js by loading the actual function
const serverCode = fs.readFileSync(path.join(__dirname, 'tools/watch-server.js'), 'utf8');

// Extract the function body
const funcStart = serverCode.indexOf('function parseJsonl(content)');
let braceCount = 0;
let funcEnd = -1;
for (let i = serverCode.indexOf('{', funcStart); i < serverCode.length; i++) {
  if (serverCode[i] === '{') braceCount++;
  if (serverCode[i] === '}') braceCount--;
  if (braceCount === 0) { funcEnd = i + 1; break; }
}

const funcCode = serverCode.slice(funcStart, funcEnd);
eval(funcCode); // defines parseJsonl in this scope

const content = fs.readFileSync(
  '/Users/michael_wegter@optum.com/Library/Application Support/Code/User/workspaceStorage/fcc20906361594561f162b3ca67d5e76/chatSessions/fcc1850a-cecc-4d1e-bbd5-31513c7312e1.jsonl',
  'utf8'
);

const result = parseJsonl(content);
console.log('Requests count:', result?.requests?.length);
console.log('Non-null requests:', result?.requests?.filter(r => r !== null && r !== undefined).length);
console.log('Requests with message.text:', result?.requests?.filter(r => r?.message?.text).length);
console.log('First request message preview:', result?.requests?.[0]?.message?.text?.substring(0, 80));
console.log('Last request message preview:', result?.requests?.[result.requests.length - 1]?.message?.text?.substring(0, 80));
