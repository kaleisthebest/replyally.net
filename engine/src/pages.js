// Emails and the owner's approve / edit / skip page.
// Healthcare: emails and the page never show review text or reviewer names (we never stored them);
// the owner chooses between fixed privacy-safe replies and cannot type free text, so no patient
// details can end up in our systems.

import { checkReply, PROBLEM_TEXT, HEALTHCARE_TEMPLATES, healthcareTemplateKeys, healthcareReply } from "./policy.js";

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const stars = (n) => "★".repeat(n) + "☆".repeat(5 - n);

const REASON_TEXT = {
  low_star: "it's a 1 to 3 star review",
  review_first: "you asked to approve every reply first",
  profile_not_listed: "this profile isn't one of the profiles you listed for automatic replies",
  healthcare: "healthcare practices approve every reply",
  claude_flag: "the review may need your judgment",
  "sensitive:legal": "it mentions legal action",
  "sensitive:injury": "it mentions an injury or safety issue",
  "sensitive:health": "it mentions a health issue",
  "sensitive:billing": "it mentions money or billing",
  "sensitive:discrimination": "it mentions discrimination or harassment",
  "sensitive:threat": "it mentions a threat or the police",
  "sensitive:privacy": "it mentions private information",
};
export const reasonText = (r) => REASON_TEXT[r] || (r && r.startsWith("check:") ? "the draft needs a small fix before posting" : "it needs your OK");

// ---------- emails ----------

export function approvalEmail({ client, review, location, link }) {
  const where = location.title || client.business;
  const why = reasonText(review.route_reason);
  const subject = `New ${review.star_rating}-star Google review for ${where}: approve the reply`;
  let text, html;
  if (client.healthcare) {
    text =
      `A new ${review.star_rating}-star review was posted on your Google profile for ${where}.\n` +
      `To protect patient privacy we don't copy reviews into our systems or emails. You can read it on your Google profile` +
      (location.maps_uri ? `: ${location.maps_uri}` : ".") + `\n\n` +
      `Our proposed reply (standard privacy-safe text):\n"${review.draft_text}"\n\n` +
      `Approve it, pick a different standard reply, or skip it here:\n${link}\n\n` +
      `Nothing is posted until you approve. Please don't send us patient details by email.\n\nReply Ally`;
    html =
      `<p>A new <b>${review.star_rating}-star</b> review was posted on your Google profile for ${esc(where)}.</p>` +
      `<p>To protect patient privacy we don't copy reviews into our systems or emails. ` +
      (location.maps_uri ? `<a href="${esc(location.maps_uri)}">Read it on your Google profile</a>.` : `You can read it on your Google profile.`) + `</p>` +
      `<p>Our proposed reply (standard privacy-safe text):</p><blockquote>${esc(review.draft_text)}</blockquote>` +
      `<p><a href="${esc(link)}"><b>Approve, change or skip this reply</b></a></p>` +
      `<p style="color:#555">Nothing is posted until you approve. Please don't send us patient details by email.</p><p>Reply Ally</p>`;
  } else {
    text =
      `New ${review.star_rating}-star review for ${where}` + (review.reviewer_name ? ` from ${review.reviewer_name}` : "") + `:\n` +
      `"${review.comment || "(rating only, no text)"}"\n\n` +
      `Our draft reply:\n"${review.draft_text}"\n\n` +
      `We're asking first because ${why}.\nApprove, edit or skip it here:\n${link}\n\n` +
      `Nothing is posted until you approve.\n\nReply Ally`;
    html =
      `<p>New <b>${review.star_rating}-star</b> review for ${esc(where)}` + (review.reviewer_name ? ` from ${esc(review.reviewer_name)}` : "") + `:</p>` +
      `<blockquote>${esc(review.comment || "(rating only, no text)")}</blockquote>` +
      `<p>Our draft reply:</p><blockquote>${esc(review.draft_text)}</blockquote>` +
      `<p>We're asking first because ${esc(why)}.</p>` +
      `<p><a href="${esc(link)}"><b>Approve, edit or skip this reply</b></a></p>` +
      `<p style="color:#555">Nothing is posted until you approve.</p><p>Reply Ally</p>`;
  }
  return { subject, text, html };
}

export function postedNoticeEmail({ client, reviews }) {
  const n = reviews.length;
  const subject = `We replied to ${n} Google review${n === 1 ? "" : "s"} for ${client.business}`;
  const items = reviews.map((r) => ({
    head: `${r.star_rating}-star review` + (!client.healthcare && r.reviewer_name ? ` from ${r.reviewer_name}` : "") + (r.title ? ` (${r.title})` : ""),
    review: client.healthcare ? null : (r.comment || "(rating only)"),
    reply: r.final_text,
  }));
  const text =
    `Here ${n === 1 ? "is the reply" : `are the ${n} replies`} we posted on Google for ${client.business}:\n\n` +
    items.map((i) => `- ${i.head}\n` + (i.review ? `  Review: "${i.review}"\n` : "") + `  Our reply: "${i.reply}"`).join("\n\n") +
    `\n\nWant a reply changed or removed, or want to approve replies first from now on? Just reply to this email.\n\nReply Ally`;
  const html =
    `<p>Here ${n === 1 ? "is the reply" : `are the ${n} replies`} we posted on Google for ${esc(client.business)}:</p>` +
    items.map((i) => `<p><b>${esc(i.head)}</b><br>` + (i.review ? `Review: <i>${esc(i.review)}</i><br>` : "") + `Our reply: ${esc(i.reply)}</p>`).join("") +
    `<p>Want a reply changed or removed, or want to approve replies first from now on? Just reply to this email.</p><p>Reply Ally</p>`;
  return { subject, text, html };
}

// ---------- approve page ----------

export function page(title, body, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${esc(title)} · Reply Ally</title><style>` +
    `:root{--bg:#f7f7f5;--card:#fff;--ink:#1d2b2a;--muted:#5b6b69;--teal:#0f766e;--line:#dfe5e4;--warn:#b45309}` +
    `@media (prefers-color-scheme:dark){:root{--bg:#121816;--card:#1b2321;--ink:#e8efed;--muted:#9fb0ad;--teal:#2dd4bf;--line:#2c3734;--warn:#f59e0b}}` +
    `body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}` +
    `main{max-width:640px;margin:0 auto;padding:24px 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:16px 0}` +
    `h1{font-size:1.3rem;margin:0 0 4px}.muted{color:var(--muted)}.stars{color:#d4a017;letter-spacing:2px}` +
    `blockquote{margin:8px 0;padding:8px 12px;border-left:3px solid var(--line);white-space:pre-wrap}` +
    `textarea{width:100%;box-sizing:border-box;min-height:140px;font:inherit;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink)}` +
    `label.opt{display:block;padding:10px;border:1px solid var(--line);border-radius:8px;margin:8px 0}` +
    `.row{display:flex;gap:12px;flex-wrap:wrap;margin-top:12px}button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid var(--teal);cursor:pointer}` +
    `.go{background:var(--teal);color:#fff}.skip{background:transparent;color:var(--ink);border-color:var(--line)}.err{color:var(--warn)}` +
    `</style></head><body><main><p class="muted">Reply Ally</p>${body}</main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" } }
  );
}

export function renderApproval(review, { token, healthcare, problems = [], text } = {}) {
  const head =
    `<h1>Approve this reply</h1><p class="muted">${esc(review.title || review.business || "")}</p>` +
    `<div class="card"><div class="stars" aria-label="${review.star_rating} stars">${stars(review.star_rating)}</div>` +
    (healthcare
      ? `<p class="muted">To protect patient privacy we don't copy the review here. ` +
        (review.maps_uri ? `<a href="${esc(review.maps_uri)}">Read it on your Google profile</a>.` : "Read it on your Google profile.") + `</p>`
      : (review.reviewer_name ? `<p><b>${esc(review.reviewer_name)}</b></p>` : "") +
        `<blockquote>${esc(review.comment || "(rating only, no text)")}</blockquote>`) +
    `<p class="muted">We asked first because ${esc(reasonText(review.route_reason))}.</p></div>`;
  const errs = problems.length
    ? `<p class="err">${problems.map((p) => esc(PROBLEM_TEXT[p] || p)).join("<br>")}</p>` : "";
  let form;
  if (healthcare) {
    const keys = healthcareTemplateKeys(review.star_rating);
    const chosen = keys.includes(review.template_key) ? review.template_key : keys[0];
    form = keys.map((k) =>
      `<label class="opt"><input type="radio" name="template" value="${k}"${k === chosen ? " checked" : ""}> ${esc(healthcareReply(k, review.office_phone))}</label>`
    ).join("") + `<p class="muted">Healthcare replies use standard privacy-safe wording so they never confirm someone is a patient. To write your own, reply on Google directly and skip this one.</p>`;
  } else {
    form = `<label for="text"><b>Reply</b> (edit if you like)</label><textarea id="text" name="text" maxlength="4000">${esc(text ?? review.draft_text)}</textarea>` +
      `<p class="muted">No links, prices, discounts or offers. Those break Google and FTC rules.</p>`;
  }
  return page("Approve reply",
    head + `<form method="post" action="/r/${esc(token)}" class="card">${errs}${form}` +
    `<div class="row"><button class="go" name="action" value="approve">Approve and post</button>` +
    `<button class="skip" name="action" value="skip">Skip, don't reply</button></div></form>`);
}

export function renderDone(review) {
  const msg = {
    posted: "This reply has been posted on Google.",
    approved: review.paused ? "Approved. Your replies are paused, so we'll post it when you resume." : "Approved. We're posting it to Google now.",
    posting: "Approved. We're posting it to Google now.",
    skipped: review.route_reason === "canceled" ? "Your Reply Ally account is canceled, so this reply wasn't posted." : "Skipped. We won't reply to this review.",
    expired: "This link has expired. Reply on Google directly, or email hello@replyally.net.",
    failed: "Approved, but posting failed. We'll look into it and let you know.",
  }[review.status] || "This review is no longer waiting for approval.";
  const dry = review.post_error && review.post_error.startsWith("dry_run") ? `<p class="muted">Test mode: nothing was actually sent to Google.</p>` : "";
  return page("Reply", `<div class="card"><h1>${esc(msg)}</h1>${dry}` +
    (review.final_text && review.status !== "skipped" ? `<blockquote>${esc(review.final_text)}</blockquote>` : "") + `</div>`);
}

export { checkReply, HEALTHCARE_TEMPLATES };
