"""Print \\Seen state of every INBOX message on the mock (uses EXAMINE so it changes nothing itself)."""
import imaplib, ssl
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
c = imaplib.IMAP4_SSL("127.0.0.1", 3993, ssl_context=ctx); c.login("owner@example.com", "testpass")
c.select("INBOX", readonly=True)
typ, data = c.uid("FETCH", "1:*", "(UID FLAGS)")
print([d.decode() for d in data if d])
c.logout()
