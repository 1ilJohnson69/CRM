import express, { Router } from 'express';
import { config } from '../../config.js';
import { handleSnsMessage, verifySns } from './email.js';
import { handleWhatsappWebhook, verifyMetaSignature } from './whatsapp.js';

/*
 * Where Meta (WhatsApp) and Amazon (SES, through SNS) report back: delivered, read, bounced, "Stop". Both read the
 * raw body (Meta's signature covers the exact bytes), so this router is mounted before the JSON parser. Nothing is
 * trusted unsigned: Meta's calls carry an HMAC of the body with the app secret, SNS messages Amazon's signature.
 */

export const webhooksRouter = Router();
webhooksRouter.use(express.raw({ type: () => true, limit: '1mb' }));

// Meta checks the address once when the webhook is registered: echo its challenge if the token matches.
webhooksRouter.get('/whatsapp', (req, res) => {
  const token = String(req.query['hub.verify_token'] ?? '');
  if (req.query['hub.mode'] === 'subscribe' && config.whatsapp.verifyToken && token === config.whatsapp.verifyToken) {
    return res.type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
  }
  res.sendStatus(403);
});

webhooksRouter.post('/whatsapp', async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!verifyMetaSignature(raw, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }
  try {
    await handleWhatsappWebhook(body);
  } catch (err) {
    console.error('whatsapp webhook failed', err);
    return res.sendStatus(500); // Meta retries
  }
  res.sendStatus(200);
});

webhooksRouter.post('/ses', async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    return res.sendStatus(400);
  }
  if (!(await verifySns(msg))) return res.sendStatus(403);
  try {
    await handleSnsMessage(msg);
  } catch (err) {
    console.error('ses webhook failed', err);
    return res.sendStatus(500); // SNS retries
  }
  res.sendStatus(200);
});
