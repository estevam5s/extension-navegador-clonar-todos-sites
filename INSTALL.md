# PageCloner — Guia de Instalação

## Como instalar no Chrome

1. Abra o Chrome e acesse `chrome://extensions/`
2. Ative o **Modo desenvolvedor** (canto superior direito)
3. Clique em **"Carregar sem compactação"**
4. Selecione a pasta `page-cloner-extension`
5. A extensão aparece na barra do Chrome — pronto!

---

## Como usar

### Captura básica (DOM + CSS + Screenshots)
1. Navegue até a página que deseja clonar
2. Clique no ícone da extensão
3. Veja os frameworks detectados automaticamente
4. Clique em **"Capturar e exportar ZIP"**
5. Escolha onde salvar o ZIP

### Com gravação de vídeo (animações)
1. Navegue até a página
2. Clique em **"Gravar animações em vídeo"**
3. **Faça scroll pela página toda** — mostre todas as animações
4. Clique em **"Parar gravação"**
5. Clique em **"Capturar e exportar ZIP"**

---

## O que está no ZIP

```
pagecloner_[site]_[timestamp].zip
├── PROMPT.md          ← Cole isso no Claude Code primeiro
├── README.md
├── dom.json           ← Árvore DOM completa com estilos
├── css.json           ← Keyframes, variáveis CSS, regras
├── animations.json    ← GSAP, Framer Motion, Lottie, Three.js
├── assets.json        ← Fontes, imagens, SVGs
├── layout.json        ← Viewport, cores, metadados
├── frameworks.json    ← Frameworks detectados
├── screenshots/
│   ├── section_001.jpg
│   ├── section_002.jpg
│   └── ...
└── recording.webm     ← (se gravado)
```

---

## Como usar no Claude Code

1. Extraia o ZIP em uma pasta
2. Abra o Claude Code nessa pasta
3. Cole o conteúdo do `PROMPT.md` no chat
4. Anexe os arquivos JSON e as screenshots
5. Se tiver `recording.webm`, mencione no prompt

---

## Limitações conhecidas

| Tecnologia | Captura | Observação |
|---|---|---|
| CSS puro | ✅ Completo | Keyframes, variáveis, transições |
| GSAP | ✅ Bom | Timelines e ScrollTriggers extraídos |
| Framer Motion | ✅ Parcial | Via React Fiber e atributos data-framer-* |
| Lottie | ✅ Bom | src, animationData quando acessível |
| Three.js/WebGL | ⚠️ Visual | Canvas não é replicável — usar vídeo como ref |
| Imagens CORS | ⚠️ Placeholder | URL salva, placeholder com mesmo tamanho |
| Vídeos externos | ⚠️ URL | Não faz download, apenas salva a URL |
