# OpenSSH server for sshastra's integration tests. Test-only: the host key
# and passwords in this directory are public fixtures, never use them anywhere
# else.
FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server openssh-client socat zsh fish iproute2 procps tmux lrzsz xauth \
    zip unzip bzip2 xz-utils zstd \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && rm -f /etc/ssh/ssh_host_*

# The server programs of In-terminal transfer (`trz` / `tsz`), a pinned
# release checked against its SHA-256.
ARG TRZSZ_VERSION=1.2.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && case "$(dpkg --print-architecture)" in \
      amd64) name=x86_64; sum=70e3e0847177d4c7b681a8ec19fa00092e422a6c628ef9d8a5db6dfbf4612add ;; \
      arm64) name=aarch64; sum=9a73c237b6b12af267e878591ff22a01c97ca9d1cd8125f9ff4ffd6df4fea97c ;; \
      *) echo "no trzsz build for this architecture" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/trzsz.tar.gz \
      "https://github.com/trzsz/trzsz-go/releases/download/v${TRZSZ_VERSION}/trzsz_${TRZSZ_VERSION}_linux_${name}.tar.gz" \
 && echo "${sum}  /tmp/trzsz.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/trzsz.tar.gz -C /usr/local/bin --strip-components=1 \
 && rm /tmp/trzsz.tar.gz \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

# Password login: tester / testpass.
RUN useradd -m -s /bin/bash tester && echo 'tester:testpass' | chpasswd \
 && groupadd sftp-test && usermod -aG sftp-test tester

# A dedicated login for the application log's secret exclusion test.
RUN useradd -m -s /bin/bash logtester && echo 'logtester:test-password-log-marker' | chpasswd

# A zsh user for the ShellIntegration tests: zester / testpass, with a plain
# prompt (and a .zshrc, so zsh skips its first-run wizard).
RUN useradd -m -s /usr/bin/zsh zester && echo 'zester:testpass' | chpasswd \
 && printf "PROMPT='%%n@%%m:%%~%%# '\n" > /home/zester/.zshrc \
 && chown zester:zester /home/zester/.zshrc

# A fish user for the ShellIntegration tests: fester / testpass, with a plain
# prompt and no greeting.
RUN useradd -m -s /usr/bin/fish fester && echo 'fester:testpass' | chpasswd \
 && mkdir -p /home/fester/.config/fish \
 && printf '%s\n' 'set -g fish_greeting' 'set -g fish_prompt_pwd_dir_length 0' \
      'function fish_prompt; printf "%s@%s:%s> " $USER (prompt_hostname) (prompt_pwd); end' \
      > /home/fester/.config/fish/config.fish \
 && chown -R fester:fester /home/fester/.config

# Elevated file access: `sudoer` / test-sudo-password-marker (a marker the
# secret exclusion tests look for) may run anything through sudo after
# typing its password; `nopasswd` / testpass (login shell zsh) may run
# only the Host's sftp-server, without a password. tester is not in sudoers.
# `/root/secret.txt` is readable by root only.
RUN apt-get update \
 && apt-get install -y --no-install-recommends sudo \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash sudoer && echo 'sudoer:test-sudo-password-marker' | chpasswd \
 && useradd -m -s /usr/bin/zsh nopasswd && echo 'nopasswd:testpass' | chpasswd \
 && touch /home/nopasswd/.zshrc && chown nopasswd:nopasswd /home/nopasswd/.zshrc \
 && printf 'sudoer ALL=(ALL:ALL) ALL\nnopasswd ALL=(root) NOPASSWD: /usr/lib/openssh/sftp-server\n' \
      > /etc/sudoers.d/elevated-files \
 && chmod 440 /etc/sudoers.d/elevated-files \
 && printf 'root only\n' > /root/secret.txt && chmod 600 /root/secret.txt

# A second factor over keyboard-interactive: `otpster` / testpass is asked
# for its password, then for a "Verification code:" (the Google
# Authenticator PAM module). The secret file `/etc/otp/otpster` (root only)
# is written by each test with fresh single-use scratch codes
# (`support::write_one_time_codes`).
RUN apt-get update \
 && apt-get install -y --no-install-recommends libpam-google-authenticator \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash otpster && echo 'otpster:testpass' | chpasswd \
 && mkdir -m 700 /etc/otp \
 && sed -i '/^@include common-auth/a auth [success=ignore default=1] pam_succeed_if.so quiet user = otpster\nauth required pam_google_authenticator.so secret=/etc/otp/${USER} user=root' /etc/pam.d/sshd \
 && grep -q pam_google_authenticator /etc/pam.d/sshd

# An unsupported interactive shell for Shell integration tests.
RUN useradd -m -s /bin/dash dashuser && echo 'dashuser:testpass' | chpasswd

# Where Shell integration types nothing (all passwords testpass):
# `deviceuser`'s login shell is a network device style command line that
# answers every line, and every `-c` command, with an error; `rbashuser`'s
# is the restricted bash; `muxuser`'s login starts tmux; `lateuser`'s login
# shows its prompt only after 6 s.
RUN printf '%s\n' '#!/bin/sh' \
      'if [ "$1" = -c ]; then echo "% Invalid input"; exit 1; fi' \
      'printf "router> "' \
      'while IFS= read -r line; do printf "%% Invalid input\nrouter> "; done' \
      > /usr/local/bin/devicecli \
 && chmod 755 /usr/local/bin/devicecli \
 && useradd -m -s /usr/local/bin/devicecli deviceuser && echo 'deviceuser:testpass' | chpasswd \
 && useradd -m -s /bin/rbash rbashuser && echo 'rbashuser:testpass' | chpasswd \
 && useradd -m -s /bin/bash muxuser && echo 'muxuser:testpass' | chpasswd \
 && printf '%s\n' "PS1='\\u@\\h:\\w\\$ '" '[ -n "$TMUX" ] || exec tmux new-session' \
      > /home/muxuser/.bash_profile \
 && chown muxuser:muxuser /home/muxuser/.bash_profile \
 && useradd -m -s /bin/bash lateuser && echo 'lateuser:testpass' | chpasswd \
 && printf '%s\n' 'sleep 6' "PS1='\\u@\\h:\\w\\$ '" > /home/lateuser/.bash_profile \
 && chown lateuser:lateuser /home/lateuser/.bash_profile

# Key login for tester with the public keys of the fixtures in keys/ (all
# test-only; id_ed25519_unauthorized is deliberately left out).
COPY --chown=tester:tester --chmod=600 keys/authorized_keys /home/tester/.ssh/authorized_keys
RUN chmod 700 /home/tester/.ssh
COPY --chmod=644 keys/id_ed25519.pub /etc/ssh/limitedauth-authorized-keys

# A fixed tree for the File panel (SftpFs) tests, owned by root: tester can
# read it but not `locked/`. `many/` holds 10,000 empty files.
RUN mkdir -p /srv/files/docs/nested /srv/files/locked /srv/files/many \
 && printf 'hello\n' > /srv/files/hello.txt \
 && printf 'x' > /srv/files/.hidden \
 && printf 'manual\n' > /srv/files/docs/readme.txt \
 && printf 'details\n' > /srv/files/docs/nested/.notes \
 && ln -s ../.hidden /srv/files/docs/file-link \
 && ln -s ../locked /srv/files/docs/folder-link \
 && ln -s docs /srv/files/docs-link \
 && ln -s missing /srv/files/dangling \
 && chmod 640 /srv/files/hello.txt \
 && chmod 700 /srv/files/locked \
 && touch -d '2024-01-02T03:04:05Z' /srv/files/hello.txt \
 && cd /srv/files/many && seq -f 'f%05g' 1 10000 | xargs touch

# Extra listing fixtures for the performance benchmark.
RUN mkdir -p /srv/performance/regular /srv/performance/links \
 && ln /srv/files/hello.txt /srv/performance/hello.txt \
 && cd /srv/performance/regular && seq -f 'f%04g' 1 1000 | xargs touch \
 && cd /srv/performance/links && seq -f 'f%04g' 1 1000 | xargs -I '{}' ln -s ../hello.txt '{}'

COPY sshd_config /etc/ssh/sshd_config
# A fixed host key, so tests know the fingerprint the server will present.
COPY ssh_host_ed25519_key ssh_host_ed25519_key.pub /etc/ssh/
RUN chmod 600 /etc/ssh/ssh_host_ed25519_key
COPY --chmod=600 ssh_host_rsa_key /etc/ssh/ssh_host_rsa_key
COPY --chmod=644 keys/certificate_ca.pub /etc/ssh/test-user-ca.pub

EXPOSE 22
HEALTHCHECK --interval=1s --timeout=2s --retries=30 \
  CMD bash -c 'exec 3<>/dev/tcp/127.0.0.1/22'
CMD ["/usr/sbin/sshd", "-D", "-e"]
