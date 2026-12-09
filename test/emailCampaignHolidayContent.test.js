/* eslint-disable no-undef */
'use strict';

/**
 * emailCampaignHolidayContent.test.js — the December 2026 revision: the
 * approved holiday greeting is shipped as the business owner's own real
 * image (crm-frontend/public/holiday-2026-greeting.jpg), never an
 * HTML/CSS recreation. Proves the image is actually referenced (not the
 * old recreated design), alt text/plain-text transcribe the real approved
 * wording, no {{first_name}} personalization was added (the approved
 * image's own "Dear Valued Customer" salutation is preserved as-is), and
 * the compliance-footer injection points this module relies on (rendered
 * by lib/emailCampaignTemplates.js at send time) are still present.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

process.env.CRM_PUBLIC_URL = process.env.CRM_PUBLIC_URL || 'https://crm.ecconstructiongroup.com';
const content = require('../lib/emailCampaignHolidayContent');

test('ships the real approved image, never the old HTML/CSS recreation', () => {
  assert.match(content.bodyHtml, /holiday-2026-greeting\.jpg/);
  // The previously-rejected design's own distinctive HTML/CSS markers must
  // never reappear.
  assert.doesNotMatch(content.bodyHtml, /font-style:italic;font-size:44px/);
  assert.doesNotMatch(content.bodyHtml, /tri-color accent band/);
});

test('the referenced image asset actually exists on disk and is a real, non-trivial JPEG', () => {
  const imgPath = path.join(__dirname, '..', 'crm-frontend', 'public', 'holiday-2026-greeting.jpg');
  assert.ok(fs.existsSync(imgPath), 'holiday-2026-greeting.jpg must exist in crm-frontend/public/');
  const stat = fs.statSync(imgPath);
  assert.ok(stat.size > 50000, 'the image should be a real photo-quality asset, not a placeholder');
});

test('the image is served through the same CRM_PUBLIC_URL pattern every other transactional email logo already uses', () => {
  assert.match(content.bodyHtml, /https:\/\/crm\.ecconstructiongroup\.com\/holiday-2026-greeting\.jpg/);
});

test('image has explicit width/height attributes and a responsive (fluid on mobile) style, with real alt text', () => {
  assert.match(content.bodyHtml, /width="1199" height="1312"/);
  assert.match(content.bodyHtml, /class="hero"/);
  assert.match(content.bodyHtml, /max-width: 640px/);
  assert.match(content.bodyHtml, /alt="EC Construction Group Happy Holidays greeting[^"]+"/);
});

test('alt text and plain-text body faithfully transcribe the approved image\'s own printed words (never reworded)', () => {
  for (const phrase of [
    'Dear Valued Customer',
    'May your Christmas be filled with love and happiness, your Hanukkah with light and joy',
    'California CSLB #1132619',
  ]) {
    assert.ok(content.bodyHtml.includes(phrase) || new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(content.bodyHtml),
      `alt text should include: ${phrase}`);
    assert.ok(content.bodyText.includes(phrase), `plain text should include: ${phrase}`);
  }
});

test('no {{first_name}} personalization token was added — the approved image\'s "Dear Valued Customer" salutation is preserved as-is', () => {
  assert.doesNotMatch(content.bodyHtml, /\{\{first_name\}\}/);
  assert.doesNotMatch(content.bodyText, /\{\{first_name\}\}/);
});

test('still carries the compliance-footer injection points every other campaign template relies on at render time', () => {
  assert.match(content.bodyHtml, /\{\{compliance_footer_html\}\}/);
  assert.match(content.bodyText, /\{\{compliance_footer_text\}\}/);
});

test('subject line is unchanged and non-promotional (no discounts/sale language)', () => {
  assert.strictEqual(content.subject, 'Happy Holidays from Our Family to Yours | EC Construction Group');
  for (const bad of ['% off', 'discount', 'sale', 'limited time', 'act now']) {
    assert.doesNotMatch(content.bodyHtml.toLowerCase(), new RegExp(bad));
    assert.doesNotMatch(content.bodyText.toLowerCase(), new RegExp(bad));
  }
});

test('module metadata (name/category) unchanged so the existing seeded template/campaign are found and refreshed, never duplicated', () => {
  assert.strictEqual(content.name, '2026 Christmas, Hanukkah & New Year Greeting');
  assert.strictEqual(content.category, 'holiday');
});
