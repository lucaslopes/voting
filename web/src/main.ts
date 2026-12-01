import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { initializeLocale } from '@/i18n'

import App from './App.vue'
import './style.css'
import './participation.css'
import './budget-and-select.css'

initializeLocale()
createApp(App).use(createPinia()).mount('#app')
