-- One-off data fix (2026-11-30), run AFTER 0006. Vitastat Medical started a Pro checkout (lead 11),
-- left it, then finished a Starter checkout (lead 12). The welcome email went out from lead 11, so its
-- private link carries lead 11's token. Move that token to lead 12 so the emailed link opens the real
-- signup (and the business info Vitastat already saved on lead 12), then mark lead 11 abandoned.
-- Nothing is deleted.
-- Copy lead 11's token to lead 12 with a "-" suffix (the token column is unique), clear lead 11, then drop the suffix.
UPDATE leads SET info_token = (SELECT info_token FROM leads WHERE id = 11) || '-',
  welcome_sent_at = (SELECT welcome_sent_at FROM leads WHERE id = 11),
  checkout_confirmed_at = (SELECT welcome_sent_at FROM leads WHERE id = 11), checkout_plan = 'Starter'
  WHERE id = 12 AND plan = 'Starter' AND (SELECT plan FROM leads WHERE id = 11) = 'Pro';
UPDATE leads SET info_token = NULL, kind = 'signup_abandoned', status = 'abandoned_checkout',
  checkout_confirmed_at = NULL WHERE id = 11 AND plan = 'Pro';
UPDATE leads SET info_token = rtrim(info_token, '-') WHERE id = 12 AND info_token LIKE '%-';
