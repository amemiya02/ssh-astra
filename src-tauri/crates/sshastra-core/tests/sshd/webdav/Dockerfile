# WebDAV server for the WebDAV Sync target tests (Apache httpd + mod_dav).
# Test-only: the login (tester / testpass) and the self-signed certificate
# and key in this directory are public fixtures, never use them anywhere else.
FROM httpd:2.4

RUN htpasswd -cbB /usr/local/apache2/conf/webdav.passwd tester testpass \
 && mkdir -p /usr/local/apache2/dav /usr/local/apache2/var \
 && chown www-data:www-data /usr/local/apache2/dav /usr/local/apache2/var \
 && echo 'Include conf/extra/webdav.conf' >> /usr/local/apache2/conf/httpd.conf

COPY webdav.conf /usr/local/apache2/conf/extra/webdav.conf
COPY server.crt /usr/local/apache2/conf/server.crt
COPY --chmod=600 server.key /usr/local/apache2/conf/server.key
