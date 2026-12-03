import express from 'express';
import {
  closePublicOrderAttemptController,
  createPublicOrderController,
  recoverPublicOrderController
} from './publicMenuController.js';
import {
  requireAuthenticatedPublicCustomer,
  requireAuthenticatedPublicCustomerForRead
} from './publicMenuAuthMiddleware.js';
import {
  publicMenuOrderCloseCustomerLimiter,
  publicMenuOrderCloseIpLimiter,
  publicMenuOrderCreateCustomerLimiter,
  publicMenuOrderCreateIpLimiter,
  publicMenuOrderRecoveryCustomerLimiter,
  publicMenuOrderRecoveryIpLimiter
} from './publicMenuRateLimiters.js';
import { validateCreateOrderBody, validateRecoverOrderBody } from './publicMenuValidators.js';

// Las operaciones de pedido requieren sesion de cliente autenticado y CSRF.
const publicMenuOrderRouter = express.Router();
const noStore = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};

// Crear pedido desde menu publico.
publicMenuOrderRouter.post(
  '/pedidos',
  // Capa 1: freno por IP para abuso general.
  publicMenuOrderCreateIpLimiter,
  // Capa 2: autentica cliente y prepara contexto de cuenta.
  requireAuthenticatedPublicCustomer,
  // Capa 3: freno por cuenta para doble envio/reintentos agresivos.
  publicMenuOrderCreateCustomerLimiter,
  validateCreateOrderBody,
  createPublicOrderController
);

publicMenuOrderRouter.post(
  '/pedidos/recuperar',
  noStore,
  publicMenuOrderRecoveryIpLimiter,
  requireAuthenticatedPublicCustomerForRead,
  publicMenuOrderRecoveryCustomerLimiter,
  validateRecoverOrderBody,
  recoverPublicOrderController
);

publicMenuOrderRouter.post(
  '/pedidos/cerrar-intento',
  noStore,
  publicMenuOrderCloseIpLimiter,
  requireAuthenticatedPublicCustomer,
  publicMenuOrderCloseCustomerLimiter,
  validateRecoverOrderBody,
  closePublicOrderAttemptController
);

export default publicMenuOrderRouter;
