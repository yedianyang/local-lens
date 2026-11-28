import { createApp } from './app.js';
import { createOAuth } from './oauth.js';
const app = createApp({ oauthFactory: createOAuth });
app.listen(47821, '127.0.0.1', () => console.log('Local Lens: http://127.0.0.1:47821'));
