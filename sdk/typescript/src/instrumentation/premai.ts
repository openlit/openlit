/** Prem AI: chat. */
import { chatPatch } from '../chat';
import { defineIntegration } from '../integration';

export default defineIntegration('premai', [
  { name: 'premai', patches: [chatPatch('PremAI.Chat.prototype', 'completions', 'premai')] },
]);
