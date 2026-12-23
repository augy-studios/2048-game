// What is liquid glass here: the dialogs, the chat button and the chat panel,
// which float over the page. The scores, board and panels stay plain.

import { startGlass } from "./glass-page.js";

startGlass({
  lens: [".modal", ".chat-btn", ".chat-panel"],
});
