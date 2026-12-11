case ":$PATH:" in
  *":$HOME/.npm-global/bin:"*) ;;
  *) if [ -d "$HOME/.npm-global/bin" ]; then PATH="$HOME/.npm-global/bin:$PATH"; fi ;;
esac
