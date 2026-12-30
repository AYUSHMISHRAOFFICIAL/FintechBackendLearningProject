
import http from 'k6/http';
import { check, sleep } from 'k6';

// Load testing configuration
export const options = {
    vus: 5,
    duration: '30s',

    thresholds: {
        http_req_failed: ['rate<0.01'],
        http_req_duration: ['p(95)<500']
    }
};

// Main virtual user execution
export default function () {

    const response = http.get('http://localhost:3000/health');

    check(response, {
        'status is 200': (r) => r.status === 200,
        'response contains Healthy': (r) =>
            r.body.includes('Healthy')
    });

    sleep(1);
}

