import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { ThemeProvider } from './components/theme/ThemeProvider'
import { startTraditionalConversion } from './i18n/traditionalDom'
import { getChineseScript } from './utils/chineseScript'

if (getChineseScript() === 'hant') {
  void startTraditionalConversion()
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </StrictMode>,
)
