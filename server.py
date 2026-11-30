"""
OBS Audio Mixer — Local HTTPS Server
เปิดด้วย: python server.py
จะสร้าง self-signed SSL cert อัตโนมัติ แล้ว serve ทั้ง HTTP และ HTTPS
"""

import http.server
import ssl
import os
import socket
import subprocess
import sys
import threading

PORT_HTTP  = 8080
PORT_HTTPS = 8443
DIR = os.path.dirname(os.path.abspath(__file__))
CERT_FILE = os.path.join(DIR, 'cert.pem')
KEY_FILE  = os.path.join(DIR, 'key.pem')


def get_lan_ip():
    """Get the LAN IP address of this machine."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return '127.0.0.1'


def generate_self_signed_cert():
    """Generate a self-signed SSL certificate using Python's ssl module."""
    if os.path.exists(CERT_FILE) and os.path.exists(KEY_FILE):
        print('  [OK] SSL cert already exists')
        return True
    
    # Try using openssl command
    try:
        subprocess.run([
            'openssl', 'req', '-x509', '-newkey', 'rsa:2048',
            '-keyout', KEY_FILE, '-out', CERT_FILE,
            '-days', '365', '-nodes',
            '-subj', f'/CN={get_lan_ip()}'
        ], check=True, capture_output=True)
        print('  [OK] SSL cert generated (openssl)')
        return True
    except (subprocess.CalledProcessError, FileNotFoundError):
        pass
    
    # Fallback: use Python to generate cert
    try:
        from cryptography import x509
        from cryptography.x509.oid import NameOID
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        import datetime
        
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        
        subject = issuer = x509.Name([
            x509.NameAttribute(NameOID.COMMON_NAME, get_lan_ip()),
        ])
        
        cert = (x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(datetime.datetime.utcnow())
            .not_valid_after(datetime.datetime.utcnow() + datetime.timedelta(days=365))
            .add_extension(
                x509.SubjectAlternativeName([
                    x509.IPAddress(ipaddress.ip_address(get_lan_ip())),
                ]),
                critical=False,
            )
            .sign(key, hashes.SHA256()))
        
        with open(KEY_FILE, 'wb') as f:
            f.write(key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.TraditionalOpenSSL,
                serialization.NoEncryption()))
        
        with open(CERT_FILE, 'wb') as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
        
        print('  [OK] SSL cert generated (cryptography)')
        return True
    except ImportError:
        pass
    
    print('  [!!] Cannot generate SSL cert. HTTPS will not be available.')
    print('       Install openssl or run: pip install cryptography')
    return False


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    """HTTP handler that serves from the mixer directory."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIR, **kwargs)
    
    def log_message(self, format, *args):
        # Suppress noisy logs, only show errors
        if '404' in str(args) or '500' in str(args):
            super().log_message(format, *args)


def start_http():
    """Start HTTP server."""
    httpd = http.server.HTTPServer(('0.0.0.0', PORT_HTTP), QuietHandler)
    print(f'  [HTTP]  http://{lan_ip}:{PORT_HTTP}')
    httpd.serve_forever()


def start_https():
    """Start HTTPS server with self-signed cert."""
    if not os.path.exists(CERT_FILE):
        return
    
    httpsd = http.server.HTTPServer(('0.0.0.0', PORT_HTTPS), QuietHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(CERT_FILE, KEY_FILE)
    httpsd.socket = ctx.wrap_socket(httpsd.socket, server_side=True)
    print(f'  [HTTPS] https://{lan_ip}:{PORT_HTTPS}  ← ใช้อันนี้สำหรับมือถือรุ่นใหม่')
    httpsd.serve_forever()


if __name__ == '__main__':
    lan_ip = get_lan_ip()
    
    print()
    print('=' * 52)
    print('  OBS Audio Mixer — Server')
    print('=' * 52)
    print()
    
    has_cert = generate_self_signed_cert()
    print()
    
    # Start servers
    t_http = threading.Thread(target=start_http, daemon=True)
    t_http.start()
    
    if has_cert:
        t_https = threading.Thread(target=start_https, daemon=True)
        t_https.start()
    
    print()
    print('  📱 เปิดบนมือถือ:')
    print(f'     http://{lan_ip}:{PORT_HTTP}')
    if has_cert:
        print(f'     https://{lan_ip}:{PORT_HTTPS}  (ถ้า http ใช้ไม่ได้)')
    print()
    print(f'  💻 เปิดบน PC:')
    print(f'     http://localhost:{PORT_HTTP}')
    print()
    print('  ⚠️  มือถือรุ่นใหม่ (S25 Ultra ฯลฯ) ต้องใช้ HTTPS')
    print('      เมื่อเปิดครั้งแรก กด "Advanced" → "Proceed" เพื่อยอมรับ cert')
    print()
    print('  กด Ctrl+C เพื่อหยุด server')
    print('=' * 52)
    
    try:
        while True:
            input()
    except (KeyboardInterrupt, EOFError):
        print('\nStopped.')
