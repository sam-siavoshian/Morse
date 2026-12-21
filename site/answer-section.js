// The question people type into a search box, answered at the top of a page:
// whether the app does it itself, how, and the page that says so. Morse comes
// after. Nothing for a page with no answer in site/answers.js.

import { escapeHtml as esc } from "./markdown.js";
import { ANSWERS, ANSWERS_CHECKED } from "./answers.js";

export function answerSection(slug) {
  const a = ANSWERS[slug];
  if (!a) return "";
  const source = a.source ? `Source: <a href="${esc(a.source[1])}" rel="noopener">${esc(a.source[0])}</a>, checked ${ANSWERS_CHECKED}.` : `Checked ${ANSWERS_CHECKED}.`;
  return `<h2 id="answer">${esc(a.question)}</h2>
    <p>${esc(a.answer)}</p>
    <p class="muted">${source}</p>
    `;
}
