import * as Joi from 'joi';

export default Joi.object({
  PORT: Joi.number().default(3400),
  MONGO_URI: Joi.string()
    .required()
    .default(process.env.MONGO_URI || ''),
  JWT_SECRET: Joi.string()
    .required()
    .default(process.env.JWT_SECRET || ''),
  CLOUDINARY_API_KEY: Joi.string()
    .required()
    .default(process.env.CLOUDINARY_API_KEY || ''),
  CLOUDINARY_API_SECRET: Joi.string()
    .required()
    .default(process.env.CLOUDINARY_API_SECRET || ''),
  CLOUDINARY_URL: Joi.string()
    .required()
    .default(process.env.CLOUDINARY_URL || ''),
  RESEND_API_KEY: Joi.string().optional(),
  MAIL_FROM: Joi.string().default('Hangaut <hangautbooking@pedxo.com>'),
  SITE_URL: Joi.string().default('https://hangaut.pedxo.com'),
  PEDXO_API_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('https://pedxo-pay-702a.onrender.com'),
  PEDXO_MERCHANT_SECRET_KEY: Joi.string().allow('').optional(),
  PEDXO_WEBHOOK_SECRET: Joi.string().allow('').optional(),
  PEDXO_HOLD_MINUTES: Joi.number().min(1).max(1440).default(15),
  // how often unsaved listing uploads get cleaned out of Cloudinary
  MEDIA_CLEANUP_MINUTES: Joi.number().min(0.05).default(1440),
  // where chat reports get emailed, they're saved in chat_reports either way
  REPORTS_EMAIL: Joi.string().email().optional(),
  ENVIRONMENT: Joi.string()
    .valid('development', 'production', 'test')
    .default(process.env.ENVIRONMENT || 'development'),
});
