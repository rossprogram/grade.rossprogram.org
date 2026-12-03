# TeX compilation for grade.rossprogram.org (ARCHITECTURE.md §5.3).
# Full TeX Live from the official image, on AWS's Lambda Node.js base image,
# which also runs locally (it includes the Lambda runtime interface emulator).

FROM texlive/texlive:latest AS texlive
# Generated format files and font maps travel with the tree.
RUN ln -s /usr/local/texlive/20* /usr/local/texlive/current

FROM public.ecr.aws/lambda/nodejs:22
# latexmk is a Perl script; XeTeX and LuaTeX use fontconfig.
RUN dnf install -y perl fontconfig && dnf clean all
COPY --from=texlive /usr/local/texlive /usr/local/texlive
ENV PATH="/usr/local/texlive/current/bin/x86_64-linux:${PATH}" \
    # Lambda's filesystem is read-only apart from /tmp.
    TEXMFVAR=/tmp/texmf-var \
    TEXMFCONFIG=/tmp/texmf-config \
    TEXMFHOME=/tmp/texmf-home \
    HOME=/tmp \
    # Untrusted input: no shell escape, and read or write only in the working directory.
    shell_escape=f \
    openin_any=p \
    openout_any=p
COPY handler.mjs ${LAMBDA_TASK_ROOT}/
CMD ["handler.handler"]
