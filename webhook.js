// Vercel serverless function. Your webhook URL will be:
// https://<your-project-name>.vercel.app/api/webhook
const { dialogflowWebhook } = require('../index.js');

module.exports = (req, res) => dialogflowWebhook(req, res);
