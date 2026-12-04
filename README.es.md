# Hamstr Music

Hamstr es una biblioteca de música que alojas tú. Configura tu propio servidor con el asistente de escritorio y escucha tu música en el móvil.

[Descargar la última versión](https://github.com/SergioDPal/ipa-builder/releases/latest) · [English](README.md) · [Documentación del compilador](BUILDER.es.md)

## 1. Configura tu servidor de música

Descarga **Hamstr Music** para el ordenador que vas a usar en la configuración:

| Ordenador | Descarga |
| --- | --- |
| Windows | Hamstr-Music-Windows.exe |
| Mac con Apple Silicon (serie M) | Hamstr-Music-macOS-arm64.dmg |
| Mac con procesador Intel | Hamstr-Music-macOS-x64.dmg |
| Linux | Hamstr-Music-Linux.AppImage |

Abre el asistente y sigue los pasos de Cloudflare. Usarás tu propia cuenta y elegirás una contraseña para tu biblioteca. Cuando el servidor esté listo, abre **Gestionar mi biblioteca** para subir archivos de audio que tengas permiso para guardar.

## 2. Instala Hamstr en el móvil

En el asistente, abre **Instalar Hamstr en el móvil** para ver la guía y los códigos QR de descarga.

- **Android:** Escanea el código de descarga o descarga **Hamstr.apk** desde la página de la versión. No se instala desde Google Play, así que Android puede pedirte permiso para instalarlo desde la app con la que lo abriste.
- **iPhone:** Sigue la guía para configurar SideStore y LocalDevVPN. Añade la fuente del asistente a SideStore y pulsa **Instalar** en Hamstr. Si no puedes añadir la fuente, descarga **Hamstr.ipa** y ábrelo con SideStore. El asistente también explica cómo renovar la instalación.

## 3. Conecta tu biblioteca

Escanea el **código QR de conexión al servidor** del asistente y escribe la contraseña de tu biblioteca. No es el mismo código que el de descarga. Tu música se queda en tu propio servidor.

## Acerca de este repositorio

Este repositorio público contiene las herramientas de publicación y las descargas. El código de la aplicación Hamstr está en otro repositorio privado. Consulta la [documentación del compilador](BUILDER.es.md) para ver cómo se generan y publican las versiones.

Las herramientas de compilación se basan en [**adro0303/ipa-builder**](https://github.com/adro0303/ipa-builder). Gracias a [Adrián (@adro0303)](https://github.com/adro0303) por el proyecto original. Consulta la [licencia MIT](LICENSE) de las herramientas.
