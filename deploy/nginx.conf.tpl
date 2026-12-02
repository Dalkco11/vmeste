# __DOMAIN__: Вместе — совместный просмотр (/opt/vmeste, node 127.0.0.1:3077)
map $http_upgrade $vmeste_connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    listen [::]:80;
    server_name __DOMAIN__;
    location ^~ /.well-known/acme-challenge/ { root /var/www/vmeste-acme; }
    location / { return 301 https://$host$request_uri; }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name __DOMAIN__;
    ssl_certificate /etc/letsencrypt/live/__DOMAIN__/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/__DOMAIN__/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    gzip on;
    gzip_types application/json text/css application/javascript text/javascript application/manifest+json;
    gzip_min_length 1024;

    # готовые видео отдаёт nginx напрямую (Range, sendfile)
    location ~ "^/media/[0-9a-f]{32}\.mp4$" {
        root /opt/vmeste/data;
        types { video/mp4 mp4; }
        add_header Cache-Control "private, max-age=86400";
        add_header Accept-Ranges bytes;
    }
    # обычный префикс (не ^~), чтобы regex выше имел приоритет
    location /media/ { return 404; }

    location = /ws {
        proxy_pass http://127.0.0.1:3077;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $vmeste_connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    # куски загрузки ≤16 МБ, без буферизации на диск nginx
    location /api/ {
        client_max_body_size 20m;
        proxy_request_buffering off;
        proxy_pass http://127.0.0.1:3077;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }

    location / {
        client_max_body_size 1m;
        proxy_pass http://127.0.0.1:3077;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
    }
}
