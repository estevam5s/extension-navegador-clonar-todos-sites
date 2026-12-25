<div align="center">

<img src="icons/icon128.png" alt="Logo: VibeCloner" width="120" />

# VibeCloner: extensão do Chrome

**Captura uma página inteira e entrega um ZIP pronto para o Claude Code reconstruir.**

Extensão Manifest V3 que lê a estrutura da página com os estilos calculados, folhas de estilo, fontes, animações e capturas por seção, grava a rolagem em vídeo e empacota tudo com um plano de reconstrução.

🔗 **Guia de instalação:** [INSTALL.md](INSTALL.md)

> 🤝 **Vai continuar o projeto (você ou outro agente/dev)?** Use em páginas suas, com autorização ou para estudo. Marca, textos e imagens de terceiros continuam sendo deles. A extensão pede acesso a todos os sites e ao depurador do Chrome: revise as permissões antes de distribuir.

<br/>

![Chrome 116+](https://img.shields.io/badge/Chrome_116%2B-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)
![Manifest V3](https://img.shields.io/badge/Manifest_V3-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)
![Versão 2.0.0](https://img.shields.io/badge/Vers%C3%A3o_2.0.0-0B5FFF?style=for-the-badge&logoColor=white)

</div>

---

## 📑 Sumário

1. [O que é](#-o-que-é)
2. [É um SaaS ou Micro-SaaS?](#-é-um-saas-ou-micro-saas)
3. [Visão geral em números](#-visão-geral-em-números)
4. [Funcionalidades](#-funcionalidades)
5. [O que vem no ZIP](#-o-que-vem-no-zip)
6. [Arquitetura](#-arquitetura)
7. [Como instalar](#-como-instalar)
8. [Estrutura de pastas](#-estrutura-de-pastas)
9. [Perguntas frequentes](#-perguntas-frequentes)
10. [Licença](#-licença)

---

## 🎯 O que é

VibeCloner: extensão do Chrome (Manifest V3) que captura uma página com DOM, CSS, fontes, animações, imagens por seção e gravação da rolagem, e exporta um ZIP para o Claude Code reconstruir o site.

---

## 🏷 É um SaaS ou Micro-SaaS?

Ferramenta de uso próprio, instalada em modo desenvolvedor. Não é um serviço.

---

## 📊 Visão geral em números

| Item | Quantidade |
|---|---|
| Arquivos no repositório | 17 |
| Linhas de código | 4.387 |
| Linguagens principais | JavaScript, HTML |

Contagem de 25/12/2026, sem dependências nem arquivos gerados pela instalação.

---

## 🧩 Funcionalidades

- Detecta os frameworks usados na página.
- Captura o DOM com estilos calculados, variáveis e quadros de animação do CSS.
- Analisa GSAP, Framer Motion, Lottie, Three.js e bibliotecas de rolagem, quando a página permite.
- Tira uma imagem por seção, rolando sozinha.
- Grava a rolagem em vídeo.
- Extrai paleta de cores, tipografia, grade e pseudo-elementos.

---

## 📦 O que vem no ZIP

| Pasta | Conteúdo |
|---|---|
| `html/` | retrato da página |
| `css/` | folhas originais e dados das regras |
| `analysis/` | DOM, animações, cores, tipografia, grade e plano de reconstrução |
| `assets/`, `fonts/` | lista de imagens e fontes |
| `motion/`, `webgl/` | o que foi observado de movimento e de cenas 3D |
| `responsive/` | dados de responsividade |
| `validation/`, `metadata/` | relatório da captura |

---

## 🧠 Arquitetura

```text
popup.js ──► background.js (service worker)
                ├── content.js            lê a página
                ├── page-interceptor.js   observa recursos carregados
                ├── recorder-offscreen.js grava a aba
                └── ZIP ──► download.js
```

Não há servidor: a captura é montada no navegador.

---

## 💻 Como instalar

1. Abra `chrome://extensions/` e ligue o **Modo do desenvolvedor**.
2. Clique em **Carregar sem compactação** e escolha esta pasta.
3. Abra a página, clique no ícone e em **Capture & Export ZIP**.
4. Extraia o ZIP e abra o Claude Code na pasta.

---

## 📁 Estrutura de pastas

```text
manifest.json          permissões e versão
background.js          captura e montagem do ZIP
content.js             leitura da página
popup.html e popup.js  a janela da extensão
recorder-offscreen.js  gravação
icons/ e assets/       marca
```

---

## ❓ Perguntas frequentes

**Ela copia o código do servidor?**
Não. Só o que o navegador já recebeu.

**Por que o INSTALL.md fala em PageCloner?**
É o nome antigo da extensão, que também aparece na pasta dos downloads.

---

## 📄 Licença

Sem arquivo de licença neste repositório: até que uma seja incluída, valem os direitos do autor. Fale com [Estevam Souza](https://www.estevamsouza.com.br/contact) antes de reutilizar.

---

<div align="center">

Feito por [Estevam Souza](https://www.estevamsouza.com.br)

</div>
