# The local update feed at a realistic speed (bytes/s), so the update window's progress shows: feed.py <port> <rate>
import http.server, sys, time
RATE = float(sys.argv[2])
class H(http.server.SimpleHTTPRequestHandler):
    def copyfile(self, src, dst):
        while True:
            b = src.read(256 * 1024)
            if not b: break
            dst.write(b); time.sleep(len(b) / RATE)
http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
