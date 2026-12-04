const fs = require('node:fs');
const path = require('node:path');

const baileysDir = process.argv[2] || '/evolution/node_modules/baileys';
const packageJson = require(path.join(baileysDir, 'package.json'));

if (packageJson.version !== '7.0.0-rc.9') {
  throw new Error(`Expected Baileys 7.0.0-rc.9, found ${packageJson.version}`);
}

const file = path.join(baileysDir, 'lib/Socket/messages-recv.js');
let source = fs.readFileSync(file, 'utf8');

const statusHandler = "    const handleStatus = async (node) => {\n" +
  '        // The offline queue loop has no catch: a throw here would stall it for this socket\n' +
  '        try {\n' +
  '            await sendMessageAck(node);\n' +
  '        }\n' +
  '        catch (error) {\n' +
  "            onUnexpectedError(error, 'acking status');\n" +
  '        }\n' +
  '    };\n';

const handlerAnchor = '    const handleNotification = async (node) => {';
const mapAnchor = "            ['notification', handleNotification]\n";
const notificationListener =
  "    ws.on('CB:notification', async (node) => {\n" +
  "        await processNode('notification', node, 'handling notification', handleNotification);\n" +
  '    });';
const statusListener =
  "    ws.on('CB:status', async (node) => {\n" +
  "        await processNode('status', node, 'handling status', handleStatus);\n" +
  '    });';

const alreadyPatched =
  source.includes(statusHandler) &&
  source.includes("            ['status', handleStatus]") &&
  source.includes(statusListener);

if (alreadyPatched) {
  console.log('Baileys status ACK patch is already applied.');
  process.exit(0);
}

if (
  source.includes('const handleStatus = async (node) => {') ||
  source.includes("['status', handleStatus]") ||
  source.includes("ws.on('CB:status'")
) {
  throw new Error('Baileys status ACK patch is only partially applied; refusing to modify the file.');
}

function replaceOnce(input, anchor, replacement, description) {
  const firstIndex = input.indexOf(anchor);
  if (firstIndex === -1 || input.indexOf(anchor, firstIndex + anchor.length) !== -1) {
    throw new Error(`Expected exactly one Baileys patch anchor: ${description}`);
  }
  return input.replace(anchor, replacement);
}

source = replaceOnce(source, handlerAnchor, `${statusHandler}${handlerAnchor}`, 'status handler');
source = replaceOnce(
  source,
  mapAnchor,
  "            ['notification', handleNotification],\n            ['status', handleStatus]\n",
  'offline node processor map',
);
source = replaceOnce(
  source,
  notificationListener,
  `${notificationListener}\n${statusListener}`,
  'status WebSocket listener',
);

fs.writeFileSync(file, source);
console.log('Applied Baileys status ACK patch.');
