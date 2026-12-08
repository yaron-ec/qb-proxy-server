/* eslint-disable no-undef */
/**
 * emailCampaignHolidayContent — the approved 2026 Christmas/Hanukkah/New
 * Year greeting: subject, HTML body, and plain-text body, exactly as given
 * by the business owner (not reworded). Kept as its own small, pure,
 * directly-testable module (no DB/network dependency) rather than embedded
 * inline in a migration or a route — this is real approved customer-facing
 * copy, and a dedicated module lets it be unit-tested and reviewed on its
 * own, the same way lib/smsTemplates.js/lib/soldWelcomeEmail.js keep
 * approved wording in its own file.
 *
 * This is a genuine holiday greeting, not a marketing promotion — no
 * discounts, sales offers, or promotional calls to action appear anywhere
 * in this content, by design, per the explicit instruction it was built
 * against.
 *
 * Logo: the REAL, existing EC Construction Group logo already used by
 * every other transactional email in this codebase
 * (crm-frontend/public/email-logo.png, served at
 * `${CRM_PUBLIC_URL}/email-logo.png` — see lib/emailTemplates.js's
 * identical LOGO_URL pattern) — never a new upload, never the
 * AI-generated logo shown in the business owner's own reference image.
 *
 * Design note (what was NOT attempted): the reference image's background
 * photo (pine branches, ornaments, a photographed menorah) is itself
 * AI-generated artwork this environment has no tool to reproduce or host,
 * and the instruction was to use it as a STYLE reference (colors, festive
 * atmosphere), not to pixel-match it. This template instead achieves the
 * "premium, elegant, festive" brief entirely with real HTML/CSS — the
 * brand's navy/gold plus Christmas red and evergreen green, a bordered,
 * multi-band card layout, a script-style "Happy Holidays" headline, and
 * tasteful Unicode ornamentation (snowflakes, stars, a menorah glyph) —
 * using no image asset beyond the one real company logo already hosted by
 * this CRM, so this ships with zero new asset/hosting dependency.
 *
 * {{first_name}} is the one personalization token, substituted at render
 * time by lib/emailCampaignTemplates.js#renderTokens — never baked in
 * here. The compliance footer (real business address + unsubscribe link)
 * is likewise appended at render time, never stored in this content, so a
 * future address change never requires editing this file.
 */
'use strict';

const crmUrl = require('../lib/crmUrl');

const NAVY = '#0B2D5C';
const GOLD = '#C9A227';
const GOLD_LIGHT = '#E8D9A8';
const RED = '#A32638';
const GREEN = '#1F5C3E';
const CREAM = '#FBF8F2';
const CHARCOAL = '#262626';

const SUBJECT = 'Happy Holidays from Our Family to Yours | EC Construction Group';

function logoUrl() {
  return `${crmUrl.getCrmBaseUrl()}/email-logo.png`;
}

const BODY_HTML = `
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<title>Happy Holidays from EC Construction Group</title>
<style>
  @media only screen and (max-width: 600px) {
    .container { width: 100% !important; }
    .px { padding-left: 20px !important; padding-right: 20px !important; }
    .headline { font-size: 32px !important; }
    .subheadline { font-size: 15px !important; letter-spacing: 1px !important; }
    .logo-img { max-width: 160px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:${CREAM};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">Warmest wishes this holiday season from all of us at EC Construction Group.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${CREAM};padding:28px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#FFFFFF;border:1px solid ${GOLD_LIGHT};border-radius:10px;overflow:hidden;">

        <!-- Logo panel -->
        <tr>
          <td align="center" class="px" style="background:#FFFFFF;padding:28px 28px 18px 28px;border-bottom:3px solid ${GOLD};">
            <img src="${logoUrl()}" alt="EC Construction Group" class="logo-img" style="max-width:200px;height:auto;display:block;">
          </td>
        </tr>

        <!-- Festive headline banner -->
        <tr>
          <td align="center" class="px" style="background:linear-gradient(135deg, ${NAVY} 0%, #123B73 100%);padding:34px 28px 30px 28px;">
            <div style="font-size:20px;letter-spacing:4px;color:${GOLD_LIGHT};margin-bottom:10px;">&#10052;&nbsp;&nbsp;&#10024;&nbsp;&nbsp;&#10052;</div>
            <div class="headline" style="font-family:Georgia,'Times New Roman',serif;font-style:italic;font-size:44px;line-height:1.15;color:${GOLD};font-weight:700;">Happy Holidays</div>
            <div class="subheadline" style="margin-top:14px;font-family:Arial,Helvetica,sans-serif;font-size:17px;letter-spacing:2px;text-transform:uppercase;color:#FFFFFF;font-weight:600;">Merry Christmas <span style="color:${GOLD_LIGHT};">&amp;</span> Happy Hanukkah</div>
            <div style="margin-top:16px;font-size:26px;color:${GOLD_LIGHT};">&#9992;&nbsp;&#127795;&nbsp;&#128367;&nbsp;&#127795;&nbsp;&#9992;</div>
          </td>
        </tr>

        <!-- Thin tri-color accent band (red / gold / green) -->
        <tr>
          <td style="height:6px;background:${RED};"></td>
        </tr>
        <tr>
          <td style="height:6px;background:${GOLD};"></td>
        </tr>
        <tr>
          <td style="height:6px;background:${GREEN};"></td>
        </tr>

        <!-- Body copy -->
        <tr>
          <td class="px" style="padding:36px 40px 10px 40px;font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:1.75;color:${CHARCOAL};">
            <p style="margin:0 0 20px 0;font-style:italic;font-size:19px;color:${NAVY};">Dear {{first_name}},</p>
            <p style="margin:0 0 18px 0;">As the holiday season fills our homes with warmth, joy, and togetherness, we wanted to take a moment to send our warmest wishes to you and your family.</p>
            <p style="margin:0 0 18px 0;">A home is more than walls and a roof. It&rsquo;s where memories are made, families come together, and life&rsquo;s most meaningful moments are shared.</p>
            <p style="margin:0 0 18px 0;">We are truly grateful for the trust you have placed in us and for the opportunity to be part of your home&rsquo;s story.</p>
            <p style="margin:0 0 8px 0;">May this holiday season fill your home with love, light, laughter, and happiness, and may the New Year bring you good health, prosperity, and beautiful new memories.</p>
          </td>
        </tr>

        <!-- Signature block -->
        <tr>
          <td align="center" class="px" style="padding:8px 40px 34px 40px;">
            <div style="border-top:1px solid ${GOLD_LIGHT};margin:10px auto 22px auto;width:72px;"></div>
            <p style="margin:0 0 16px 0;font-family:Georgia,'Times New Roman',serif;font-style:italic;font-size:18px;line-height:1.6;color:${RED};">
              From our family to yours,<br>Merry Christmas, Happy Hanukkah<br>and a wonderful New Year 2027!
            </p>
            <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:${NAVY};">
              With warmest wishes,<br>
              <strong>Yaron, Michelle &amp; the entire<br>EC Construction Group Team</strong>
            </p>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td align="center" style="background:${NAVY};padding:22px 28px 16px 28px;">
            <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;letter-spacing:1px;color:#FFFFFF;font-weight:700;">EC CONSTRUCTION GROUP</div>
            <div style="margin-top:6px;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:${GOLD_LIGHT};">California CSLB #1132619</div>
            <div style="margin-top:6px;font-family:Arial,Helvetica,sans-serif;font-size:12px;">
              <a href="https://www.ecconstructiongroup.com" style="color:${GOLD};text-decoration:none;">www.ecconstructiongroup.com</a>
            </div>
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

Dear {{first_name}},

As the holiday season fills our homes with warmth, joy, and togetherness, we wanted to take a moment to send our warmest wishes to you and your family.

A home is more than walls and a roof. It's where memories are made, families come together, and life's most meaningful moments are shared.

We are truly grateful for the trust you have placed in us and for the opportunity to be part of your home's story.

May this holiday season fill your home with love, light, laughter, and happiness, and may the New Year bring you good health, prosperity, and beautiful new memories.

From our family to yours, Merry Christmas, Happy Hanukkah, and a wonderful New Year 2027!

With warmest wishes,
Yaron, Michelle & the entire EC Construction Group Team

EC Construction Group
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
