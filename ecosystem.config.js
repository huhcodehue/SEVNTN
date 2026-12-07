// PM2 process file:  pm2 start ecosystem.config.js && pm2 save
// KEEP instances at 1. Upload progress, the conversion queue and the data file all live in this one process.
module.exports = {
  apps: [{
    name: 'bluebee',
    script: 'server.js',
    instances: 1,
    exec_mode: 'fork',
    max_memory_restart: '6G',
    kill_timeout: 35000,          // lets a restart wait for running conversions (server.js allows 30s)
    env: { NODE_ENV: 'production' }
  }]
};
