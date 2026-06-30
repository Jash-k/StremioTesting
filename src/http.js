const axios = require('axios');
const { REQUEST_TIMEOUT_MS, USER_AGENT } = require('./config');

const http = axios.create({
  timeout: REQUEST_TIMEOUT_MS,
  headers: {
    'User-Agent': USER_AGENT,
    Accept: 'application/json, text/plain, */*'
  }
});

module.exports = { http };
