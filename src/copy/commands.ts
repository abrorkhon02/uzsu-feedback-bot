export const memberCommands = [
  { command: 'new', description: 'Send a new case' },
  { command: 'status', description: 'Check a case with your access key' },
  { command: 'mycases', description: 'List the cases you sent with your name' },
  { command: 'privacy', description: 'What is stored and who reads it' },
  { command: 'myid', description: 'Show your Telegram id' },
  { command: 'cancel', description: 'Cancel what you are doing' },
];

const switchCommands = [
  { command: 'takeanap', description: 'hold new cases and updates in this chat' },
  { command: 'wakeup', description: 'post what this chat held' },
  { command: 'shutup', description: 'silent mode in this chat' },
  { command: 'speak', description: 'notifications back on in this chat' },
  { command: 'vibecheck', description: 'settings of this chat' },
];

export const switchCommandNames = switchCommands.map((c) => c.command);

const caseCommand = { command: 'case', description: 'show a case card here: /case UZ-XXXX' };

export const managerCommands = [
  { command: 'whatsup', description: 'open cases' },
  ...switchCommands,
  caseCommand,
  { command: 'help', description: 'list the commands' },
];

export const reviewerCommands = [...switchCommands, caseCommand];

export const groupCommands = [
  { command: 'whatsup', description: 'refresh the pinned open-cases board' },
  { command: 'help', description: 'list the commands' },
];

export const groupAdminCommands = [
  { command: 'whatsup', description: 'refresh the pinned open-cases board' },
  ...switchCommands,
  caseCommand,
  { command: 'help', description: 'list the commands' },
];

export const groupCommandNames = ['whatsup', ...switchCommandNames, 'case', 'help'];

export const teamCommandAliases: Record<string, string> = {
  pause: 'takeanap',
  resume: 'wakeup',
  quiet: 'shutup',
  loud: 'speak',
  cases: 'whatsup',
  settings: 'vibecheck',
  nap: 'takeanap',
  shh: 'shutup',
  megaphone: 'speak',
  halp: 'help',
  takeawalk: 'takeanap',
  gmvietnam: 'wakeup',
};

export const profile = {
  shortDescription: 'Ideas, praise, complaints, hot takes: this toaster takes them all 🍞 Named or anonymous.',
  description:
    'Ideas, praise, complaints, hot takes: this toaster takes them all. 🍞\n' +
    'Send with your name or anonymously. Anonymous means the team is never told who sent it.\n' +
    '/privacy explains what is stored and who reads what.',
};
