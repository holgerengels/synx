const mongoose = require('mongoose');
const config = require('../config');

function connectMongo() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || config.mongodb?.uri || 'mongodb://localhost:27017/synx_logs';
    return mongoose.connect(uri);
}

module.exports = { connectMongo };
