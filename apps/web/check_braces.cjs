const fs = require('fs');
const content = fs.readFileSync('src/components/TaskDagGraph.tsx', 'utf8');
let parenCount = 0;
let lineNum = 1;
let inString = false;
let stringChar = '';
let inTemplate = false;
for (let i = 0; i < content.length; i++) {
  const c = content[i];
  if (c === '\n') lineNum++;
  if (inString) {
    if (c === stringChar && content[i-1] !== '\\') inString = false;
    continue;
  }
  if (inTemplate) {
    if (c === '`' && content[i-1] !== '\\') inTemplate = false;
    continue;
  }
  if (c === '"' || c === "'") {
    inString = true;
    stringChar = c;
    continue;
  }
  if (c === '`') {
    inTemplate = true;
    continue;
  }
  if (c === '(') console.log('Line', lineNum, ': (');
  else if (c === ')') console.log('Line', lineNum, ': )');
}
console.log('Final paren count:', parenCount);