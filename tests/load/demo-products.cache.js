import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const cacheHits = new Counter('cache_hits');
const cacheMisses = new Counter('cache_misses');

export const options = {
    vus: 1,
    iterations: 20,

    thresholds: {
        http_req_failed: ['rate<0.01'],
        http_req_duration: ['p(95)<500']
    }
};

export default function () {
    const response = http.get(
        'http://localhost:3000/api/v1/demo-products'
    );

    const payload = response.json();

    check(response, {
        'status is 200': (r) => r.status === 200,
        'valid cache source': () =>
            payload.source === 'CACHE' ||
            payload.source === 'DATABASE'
    });

    if (payload.source === 'CACHE') {
        cacheHits.add(1);
    } else if (payload.source === 'DATABASE') {
        cacheMisses.add(1);
    }

    sleep(1);
}
