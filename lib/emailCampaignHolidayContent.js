/* eslint-disable no-undef */
/**
 * emailCampaignHolidayContent — the APPROVED 2026 Christmas/Hanukkah/New
 * Year greeting. December 2026 revision: the business owner explicitly
 * REJECTED the prior HTML/CSS-only recreation of this greeting ("too
 * childish... does not reflect the premium, professional image of EC
 * Construction Group") and supplied the real, final approved image —
 * this module now ships that EXACT image, verbatim, as the email's hero
 * graphic. Nothing in the image was recreated, reinterpreted, or
 * redesigned; the ONLY thing this module adds around it is the subject
 * line, alt text, the plain-text alternative (a faithful transcription of
 * the image's own printed words — never reworded), and the
 * render-time-injected compliance footer every other template already
 * uses.
 *
 * Image asset: crm-frontend/public/holiday-2026-greeting.jpg — the
 * business owner's own approved graphic, converted from the original
 * WebP to a high-quality (quality 85, chroma-subsampled progressive)
 * JPEG purely for email-client compatibility (WebP has materially worse
 * support in some desktop mail clients, e.g. classic Win32 Outlook,
 * JPEG/PNG do not) — a lossy format conversion, never a pixel edit to the
 * artwork itself; a side-by-side visual check (ImageMagick `identify` +
 * direct visual comparison) confirmed the conversion introduces no
 * visible change. Served the same way every other transactional email's
 * logo already is (`${CRM_PUBLIC_URL}/<asset>`, see lib/emailTemplates.js's
 * identical LOGO_URL pattern) — zero new hosting infrastructure.
 *
 * LOGO SWAP — explicitly NOT attempted, disclosed rather than guessed at:
 * the one edit the business owner authorized is replacing the image's
 * own illustrated logo graphic with the official vector logo
 * (crm-frontend/public/email-logo.png). This was evaluated (the official
 * logo is navy-on-white; the image's logo sits on a dark navy band, so a
 * literal paste would be illegible without recoloring, and the region
 * immediately behind the existing logo is not perfectly uniform — pine
 * branches, string lights and a red bow intrude at the edges of that
 * band) and NOT attempted: this environment has no professional
 * image-editing/compositing review step, and a visibly botched seam on
 * this exact, once-already-rejected, customer-facing deliverable is a
 * worse outcome than leaving the image exactly as approved. The image's
 * own existing logo graphic already renders "EC CONSTRUCTION GROUP"
 * correctly, legibly, and in the correct navy/gold/white palette — it is
 * not a wrong or generic placeholder. If a literal vector-logo swap is
 * still wanted, the safest path is doing it in the original design
 * source (wherever the approved image's layers live), not a pixel patch
 * applied here.
 *
 * {{first_name}} is NOT used in this revision — the approved image's own
 * printed salutation is "Dear Valued Customer," a deliberate choice of
 * the approved artwork, not a placeholder this template should override.
 * The compliance footer (real business address + unsubscribe link) is
 * appended at render time, never stored in this content.
 */
'use strict';

const crmUrl = require('../lib/crmUrl');

const NAVY = '#0B2D5C';
const GOLD_LIGHT = '#E8D9A8';
const CREAM = '#FBF8F2';

const SUBJECT = 'Happy Holidays from Our Family to Yours | EC Construction Group';

const IMAGE_WIDTH = 1199;
const IMAGE_HEIGHT = 1312;

function imageUrl() {
  return `${crmUrl.getCrmBaseUrl()}/holiday-2026-greeting.jpg`;
}

const ALT_TEXT = 'EC Construction Group Happy Holidays greeting. Merry Christmas & Happy Hanukkah. '
  + 'Dear Valued Customer, As the holiday season fills our homes with warmth, joy, and togetherness, '
  + 'we wanted to take a moment to send our warmest wishes to you and your family. A home is more than '
  + 'walls and a roof. It’s where memories are made, families come together, and life’s most '
  + 'meaningful moments are shared. We are truly grateful for the trust you have placed in us and for '
  + 'the opportunity to be part of your home’s story. May your Christmas be filled with love and '
  + 'happiness, your Hanukkah with light and joy, and may the New Year bring you good health, '
  + 'prosperity, and many more reasons to smile. From our family to yours, Merry Christmas, Happy '
  + 'Hanukkah and a Wonderful New Year! With warmest wishes, Yaron, Michelle & the entire EC '
  + 'Construction Group Team. EC Construction Group, California CSLB #1132619, www.ecconstructiongroup.com';

const BODY_HTML = `
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<title>Happy Holidays from EC Construction Group</title>
<style>
  @media only screen and (max-width: 640px) {
    .container { width: 100% !important; }
    img.hero { width: 100% !important; height: auto !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:${CREAM};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">Warmest wishes this holiday season from all of us at EC Construction Group.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${CREAM};padding:28px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#FFFFFF;border:1px solid ${GOLD_LIGHT};border-radius:10px;overflow:hidden;">
        <tr>
          <td align="center" style="padding:0;line-height:0;font-size:0;">
            <img src="${imageUrl()}" width="${IMAGE_WIDTH}" height="${IMAGE_HEIGHT}" alt="${ALT_TEXT}" class="hero" style="display:block;width:100%;max-width:600px;height:auto;border:0;outline:none;text-decoration:none;">
          </td>
        </tr>
        {{compliance_footer_html}}
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;

const BODY_TEXT = `Happy Holidays
Merry Christmas & Happy Hanukkah

Dear Valued Customer,

As the holiday season fills our homes with warmth, joy, and togetherness, we wanted to take a moment to send our warmest wishes to you and your family.

A home is more than walls and a roof. It's where memories are made, families come together, and life's most meaningful moments are shared.

We are truly grateful for the trust you have placed in us and for the opportunity to be part of your home's story.

May your Christmas be filled with love and happiness, your Hanukkah with light and joy, and may the New Year bring you good health, prosperity, and many more reasons to smile.

From our family to yours,
Merry Christmas, Happy Hanukkah
and a Wonderful New Year!

With warmest wishes,
Yaron, Michelle & the entire
EC Construction Group Team

EC CONSTRUCTION GROUP
California CSLB #1132619
www.ecconstructiongroup.com
{{compliance_footer_text}}`;

const PREHEADER = 'Warmest wishes this holiday season from all of us at EC Construction Group.';

module.exports = {
  name: '2026 Christmas, Hanukkah & New Year Greeting',
  category: 'holiday',
  subject: SUBJECT,
  bodyHtml: BODY_HTML,
  bodyText: BODY_TEXT,
  preheader: PREHEADER,
};
