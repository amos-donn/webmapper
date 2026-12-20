#!/usr/bin/env node
// One-shot real form submission check for Pass 3.
// Packs a public WordPress post whose comment form allows guests (no login),
// fills the form inside the Webmapper snapshot, submits one harmless comment,
// and records whether the POST left through /api/live-api.

import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.WM_BASE || 'https://amos-donn.github.io/webmapper/';
const API = process.env.WM_API || 'https://webmapper-api.amos-donn.workers.dev';
const TARGET = 'https://www.emanuelebartolesi.com/guestbook';
const OUT = path.join(ROOT, 'harness-artifacts', 'pass3-real-form');

const COMMENT =
  'Webmapper form test: harmless automated test message from a form-submit check. Please remove if not wanted.';
const AUTHOR = 'Webmapper Test';

async function main() {
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const apiRequests = [];
  const requestsById = new Map();
  page.on('request', (request) => {
    if (!request.url().startsWith(API + '/api/')) return;
    const record = {
      path: new URL(request.url()).pathname,
      method: request.method(),
      status: null,
      targetUrl: '',
      targetMethod: '',
      bodyBase64: '',
    };
    try {
      const post = request.postData();
      if (post && record.path === '/api/live-api') {
        const body = JSON.parse(post);
        record.targetUrl = String(body.url || '');
        record.targetMethod = String(body.method || '');
        record.bodyBase64 = String(body.bodyBase64 || '');
        record.headers = body.headers || {};
      }
    } catch {}
    apiRequests.push(record);
    requestsById.set(request, record);
  });
  page.on('response', (response) => {
    const record = requestsById.get(response.request());
    if (record) record.status = response.status();
  });

  const result = {
    target: TARGET,
    base: BASE,
    api: API,
    ranAt: new Date().toISOString(),
    status: 'started',
    comment: COMMENT,
    error: '',
    formSubmitRequest: null,
    screenshot: '',
  };

  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: /open interact/i }).first().click();
    const input = page.locator('input[aria-label="Web address to pack"]');
    await input.waitFor({ state: 'visible', timeout: 15000 });
    const appPack = page.locator('[data-interact-pack-mode-option="advanced"]');
    if ((await appPack.count()) > 0 && (await appPack.getAttribute('aria-pressed')) !== 'true') await appPack.click();
    await input.fill(TARGET);
    await page.locator('.interact-submit-btn').click();

    const outcome = await Promise.race([
      page
        .waitForSelector('[data-interact-status="player"][data-interact-frame-ready="true"]', { timeout: 120000 })
        .then(() => 'player'),
      page.waitForSelector('[data-interact-status="error"]', { timeout: 120000 }).then(() => 'error'),
    ]).catch(() => 'timeout');
    result.packOutcome = outcome;
    if (outcome !== 'player') {
      const errorHeading = ((await page.locator('[data-interact-error-url] h1').first().innerText().catch(() => '')) || '').trim();
      const errorText = ((await page.locator('[data-interact-error-url]').first().innerText().catch(() => '')) || '').trim();
      const errorCode = (await page.locator('[data-interact-error-code]').first().getAttribute('data-interact-error-code').catch(() => '')) || '';
      const shot = path.join(OUT, 'pack-error.png');
      await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
      result.screenshot = path.relative(ROOT, shot);
      result.errorCode = errorCode;
      result.errorHeading = errorHeading;
      result.errorDetail = errorText.slice(0, 600);
      result.error = 'Pack did not reach the player state: ' + outcome;
      result.status = 'failed';
    } else {
      await page.waitForTimeout(4000);
      let frame = null;
      for (const candidate of page.frames()) {
        if (candidate === page.mainFrame()) continue;
        try {
          const hasForm = await candidate.evaluate(() => Boolean(document.querySelector('#guestbook-form, #note, form[action*="formspree.io"]')));
          if (hasForm) {
            frame = candidate;
            break;
          }
        } catch {}
      }
      if (!frame) {
        result.error = 'No comment form found in the snapshot frame';
        result.status = 'failed';
      } else {
        const before = await frame.evaluate(() => ({
          url: location.href,
          formAction: document.querySelector('#guestbook-form')?.getAttribute('action') || '',
          hasNote: Boolean(document.querySelector('#note')),
        }));
        result.before = before;
        const comment = COMMENT;
        const author = AUTHOR;
        await frame.evaluate(
          ({ comment, author }) => {
            const setValue = (selector, value) => {
              const el = document.querySelector(selector);
              if (!el) return false;
              el.focus();
              el.value = value;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            };
            setValue('#nickname', author);
            setValue('#note', comment);
          },
          { comment, author },
        );
        await page.waitForTimeout(300);
        await frame.locator('#guestbook-form button[type="submit"]').click({ timeout: 10000 }).catch(async () => {
          await frame.evaluate(() => {
            const form = document.querySelector('#guestbook-form');
            if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          });
        });
        const deadline = Date.now() + 25000;
        let match = null;
        while (Date.now() < deadline) {
          match = apiRequests.find((r) => r.targetUrl.includes('formspree.io/f/xleaadly'));
          if (match && match.status !== null) break;
          await page.waitForTimeout(200);
        }
        await page.waitForTimeout(1500);
        result.formSubmitRequest = match || null;
        result.status = match && match.status !== null && match.status >= 200 && match.status < 400 ? 'pass' : 'failed';
        if (!result.formSubmitRequest) result.error = 'No formspree note POST reached /api/live-api';
        const shot = path.join(OUT, 'after-submit.png');
        await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
        result.screenshot = path.relative(ROOT, shot);
      }
    }
  } catch (error) {
    result.status = 'failed';
    result.error = String(error && error.message ? error.message : error).slice(0, 500);
  }

  await writeFile(path.join(OUT, 'summary.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await context.close();
  await browser.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
