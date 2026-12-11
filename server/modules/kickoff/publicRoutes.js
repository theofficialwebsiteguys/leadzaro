'use strict';

const router = require('express').Router();
const multer = require('multer');
const { env } = require('../../core/config/env');
const { success } = require('../../utils/response');
const {
  kickoffIpLimiter, kickoffStartLimiter, kickoffAccessLimiter, kickoffUploadLimiter, kickoffRecoveryLimiter, kickoffCheckoutLimiter,
} = require('../../middleware/rateLimiter');
const { requireKickoffAccess } = require('./kickoffAccess');
const service = require('./kickoffService');
const assetService = require('./kickoffAssetService');
const checkout = require('./kickoffCheckoutService');

/**
 * The public kickoff API (ADR 0018), mounted at /api/v1/public/kickoffs and
 * called cross-origin by the marketing site (see the CORS rule in app.js).
 * No account: everything past `start` is authorized by the X-Kickoff-Token
 * header, which resolves to exactly one kickoff. Every route sits behind a
 * per-IP ceiling; starting and recovery are also limited per IP, and the
 * rest per kickoff once the token has been verified.
 */

const PASSTHROUGH = ['code', 'fields'];

function handle(fn) {
  return async (req, res, next) => {
    try {
      return success(res, (await fn(req)) ?? {});
    } catch (err) {
      if (!err.statusCode) return next(err);
      const body = { success: false, message: err.message };
      for (const key of PASSTHROUGH) if (err[key] !== undefined) body[key] = err[key];
      return res.status(err.statusCode).json(body);
    }
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: assetService.MAX_FILE_BYTES, files: 1, fields: 4 },
});

function singleFile(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    const tooLarge = err.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({
      success: false,
      code: tooLarge ? 'too_large' : 'bad_upload',
      message: tooLarge ? 'That file is larger than 20 MB. Try a smaller copy, or send it to us later.' : 'That upload didn’t come through. Try again.',
    });
  });
}

router.use(kickoffIpLimiter);

// What the page needs before anything is saved: whether online kickoff is
// available here, and the plan price as the server will charge it.
router.get('/config', handle(async () => ({
  ...(await checkout.publicOffer()),
  uploads: {
    maxFileBytes: assetService.MAX_FILE_BYTES,
    maxFiles: assetService.MAX_FILES,
    extensions: Object.keys(assetService.TYPES),
  },
})));

router.get('/invitations/:token', kickoffStartLimiter, handle((req) => service.invitationPreview(req.params.token)));

router.post('/', kickoffStartLimiter, handle((req) => service.start({
  submissionKey: req.body?.submissionKey,
  answers: req.body?.answers,
  inviteToken: req.body?.inviteToken || null,
  // Honeypot: hidden from people, filled in by bots.
  honeypot: req.body?.fax,
})));

router.post('/recover', kickoffRecoveryLimiter, handle((req) => service.recover(req.body?.email)));

router.use('/current', requireKickoffAccess(), kickoffAccessLimiter);
router.get('/current', handle((req) => service.getForClient(req.kickoff, req.kickoffAccess)));
router.put('/current', handle((req) => service.update(req.kickoff, req.kickoffAccess, req.body?.answers)));
router.patch('/current/details', handle((req) => service.addDetails(req.kickoff, req.kickoffAccess, req.body?.answers)));
router.post('/current/assets', kickoffUploadLimiter, singleFile, handle(async (req) => {
  if (!req.file) {
    const err = new Error('Choose a file to upload.');
    err.statusCode = 422;
    throw err;
  }
  const asset = await assetService.upload(req.kickoff, {
    buffer: req.file.buffer, originalName: req.file.originalname, mimeType: req.file.mimetype, kind: req.body?.kind,
  });
  return { asset };
}));
router.delete('/current/assets/:assetId', handle((req) => assetService.remove(req.kickoff, req.params.assetId)));
router.post('/current/checkout', kickoffCheckoutLimiter, handle((req) => checkout.startCheckout(req.kickoff)));

// Development mock mode only — refused everywhere else by the service itself.
if (!env.IS_PRODUCTION) {
  router.post('/current/checkout/simulate', handle((req) => checkout.simulate(req.kickoff, req.body?.outcome === 'processing' ? 'processing' : 'paid')));
}

module.exports = router;
