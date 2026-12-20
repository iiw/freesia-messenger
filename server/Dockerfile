# The Freesia server image: one static binary on a minimal base with CA
# certificates (needed for Let's Encrypt and push services).
FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /freesia ./cmd/freesia

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /freesia /usr/local/bin/freesia
USER nonroot
EXPOSE 443 80 8081
ENTRYPOINT ["/usr/local/bin/freesia"]
CMD ["serve"]
