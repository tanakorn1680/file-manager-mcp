// The old unauthenticated endpoint has been removed on purpose (it used the server's GitHub token for anyone).
// Use /api/mcp (for AI) and the setup page (/) instead.
module.exports = function handler(req, res) {
  res.status(410).json({ ok: false, error: 'This endpoint was removed. Use /api/mcp.' });
};
