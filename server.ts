import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import { createPredictRouter } from './server/predictRouter.ts'
import { createBackendRouter, WeatherStore } from './server/weather.ts'

async function start() {
  const app = express()
  app.use(express.json({ limit: '2mb' }))

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    next()
  })

  const weather = new WeatherStore()
  const { router: predictRouter, state } = createPredictRouter(weather)
  const backendRouter = createBackendRouter(
    weather,
    () => state.G,
    () => state.preds.get(0)!,
    () => state.bmtc,
  )

  app.use(backendRouter)
  app.use(predictRouter)

  // Warm weather asynchronously on startup
  void weather.ensureFresh()

  const isProd = process.env.NODE_ENV === 'production'
  if (!isProd) {
    const { createServer } = await import('vite')
    const vite = await createServer({
      server: { middlewareMode: true, host: '0.0.0.0', port: 3000 },
      appType: 'spa',
    })
    app.use(vite.middlewares)
  } else {
    const distDir = path.resolve(process.cwd(), 'dist')
    app.use(express.static(distDir))
    app.use((_req, res) => {
      const indexHtml = path.join(distDir, 'index.html')
      if (fs.existsSync(indexHtml)) res.sendFile(indexHtml)
      else res.status(404).send('Build output not found')
    })
  }

  const port = Number(process.env.PORT) || 3000
  app.listen(port, '0.0.0.0', () => {
    console.log(`GoldenPath running on http://0.0.0.0:${port}`)
  })
}

void start()
