'use strict';

const express = require('express');
const controller = require('../controllers/monitorController');

const router = express.Router();

// Read-only: serverStatus and hostInfo on the cluster in session. There is no
// write here and there never should be — this endpoint exists to watch the
// server, and a monitor that can change what it measures is not one.
router.get('/live', controller.live);

// The slow operations on that same cluster: what is running now, and what the
// server has recently logged as slow. Read-only for the same reason — this
// reports on the server, and must never change what it is reporting on.
router.get('/slow-ops', controller.slowOps);

module.exports = router;
